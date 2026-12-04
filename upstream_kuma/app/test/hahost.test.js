// A Home Assistant instance's own monitor reports the machine it runs on:
// CPU, memory, disks and uptime from the System Monitor integration's
// sensors (any token), its other sensors and update entities, and what
// Home Assistant says about itself over the WebSocket API (system health,
// and the Supervisor's info when it answers). A missing sensor says which
// to enable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHa } from './fake-ha.js';
import { haSystem, wsUrl } from '../src/haws.js';
import { fromStates, readStates, forgetFound } from '../src/hasensors.js';
import { checkHaEntity, setHaServers } from '../src/checkers/homeassistant.js';
import { availableReadings, evaluate } from '../src/problems.js';
import { resourceValues } from '../src/resources.js';
import { canRead } from '../public/js/readings.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const st = (id, state, name, unit, extra = {}) => ({ entity_id: id, state: String(state), attributes: { friendly_name: name, ...(unit ? { unit_of_measurement: unit } : {}), ...extra } });
// System Monitor on a Raspberry Pi, as Home Assistant names its sensors
const SYSMON = () => [
  st('sensor.system_monitor_processor_use', 12.3, 'System Monitor Processor use', '%'),
  st('sensor.system_monitor_memory_usage', 41.7, 'System Monitor Memory usage', '%'),
  st('sensor.system_monitor_memory_use', 3330.2, 'System Monitor Memory use', 'MiB'),
  st('sensor.system_monitor_memory_free', 4660.1, 'System Monitor Memory free', 'MiB'),
  st('sensor.system_monitor_disk_usage', 26.7, 'System Monitor Disk usage /', '%'),
  st('sensor.system_monitor_disk_usage_media', 71.2, 'System Monitor Disk usage /media', '%'),
  st('sensor.system_monitor_last_boot', new Date(NOW - 3 * 86400000).toISOString(), 'System Monitor Last boot'),
  st('sensor.system_monitor_processor_temperature', 52.1, 'System Monitor Processor temperature', '°C'),
  st('sensor.system_monitor_load_1m', 0.42, 'System Monitor Load (1m)'),
  st('update.home_assistant_core_update', 'on', 'Home Assistant Core Update', null, { installed_version: '2026.11.3', latest_version: '2026.12.0' }),
  st('update.home_assistant_operating_system_update', 'off', 'Home Assistant Operating System Update', null, { latest_version: '16.3' }),
  st('light.kitchen', 'on', 'Kitchen'),
];

test('System Monitor sensors: the machine, the rest, updates, and what to enable', () => {
  const d = fromStates(SYSMON(), NOW);
  assert.deepEqual(d.summary, { cpu: 12.3, memory: 41.7, disks: [{ name: '/', value: 26.7 }, { name: '/media', value: 71.2 }], uptime: 3 * 86400 });
  assert.equal(d.boot, NOW - 3 * 86400000);
  assert.deepEqual(d.facts, { 'Core update': '2026.12.0', 'OS update': 'no' });
  assert.deepEqual(d.notes, []);
  assert.deepEqual(d.sensors.find((x) => x.key === 'processor_temperature'), { id: 'sensor.system_monitor_processor_temperature', key: 'processor_temperature', name: 'Processor temperature', value: 52.1, unit: '°C', dead: false });
  assert.ok(!d.sensors.some((x) => x.id === 'light.kitchen'));

  // two not enabled, one unavailable: say which, by name and entity id
  const some = fromStates(SYSMON().filter((s) => !/processor_use|last_boot/.test(s.entity_id)).map((s) => (s.entity_id.endsWith('memory_usage') ? { ...s, state: 'unavailable' } : s)), NOW);
  assert.deepEqual(some.notes, [
    'Enable Processor use (sensor.system_monitor_processor_use) in the System Monitor integration, for its CPU',
    'Memory usage (sensor.system_monitor_memory_usage) is unavailable in Home Assistant',
    'Enable Uptime (sensor.system_monitor_uptime) or Last boot (sensor.system_monitor_last_boot) in the System Monitor integration, for its uptime',
  ]);
  assert.deepEqual([some.summary.cpu, some.summary.memory, some.summary.uptime], [null, null, null]);
  // no System Monitor at all
  assert.match(fromStates([st('light.kitchen', 'on', 'Kitchen')]).notes[0], /^Add the System Monitor integration \(Settings → Devices & services\) and enable its Processor use, Memory usage, Disk usage \/, Uptime sensors/);
  // the boot time named Uptime (as some Home Assistant versions do), or a duration
  const up = (state, unit) => fromStates([...SYSMON().filter((s) => !s.entity_id.endsWith('last_boot')), st('sensor.system_monitor_uptime', state, 'System Monitor Uptime', unit)], NOW);
  assert.equal(up(new Date(NOW - 5 * 3600000).toISOString()).summary.uptime, 5 * 3600);
  assert.deepEqual(up(new Date(NOW - 5 * 3600000).toISOString()).notes, []);
  assert.equal(up(2.5, 'd').summary.uptime, 2.5 * 86400);
  // renamed entity ids still count, by their System Monitor name
  const renamed = fromStates([st('sensor.pi_cpu', 9, 'System Monitor Processor use', '%')]);
  assert.equal(renamed.summary.cpu, 9);
});

test('the sensors are looked for now and then, and read one by one in between', async (t) => {
  let states = SYSMON();
  const ha = await fakeHa({ states: () => states });
  t.after(ha.close);
  forgetFound();
  const get = (path) => fetch(`${ha.url}${path}`, { headers: { Authorization: 'Bearer tok' } }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))));
  let clock = NOW;
  assert.equal((await readStates('h1', get, clock)).length, 11, 'System Monitor and updates, not the light');
  ha.hits.length = 0;
  clock += 60000;
  await readStates('h1', get, clock);
  assert.equal(ha.hits.length, 11, 'one each, no full list');
  assert.ok(ha.hits.every((p) => p.startsWith('/api/states/')));
  clock += 10 * 60000 + 1;
  ha.hits.length = 0;
  await readStates('h1', get, clock);
  assert.deepEqual(ha.hits, ['/api/states'], 'looked for again after ten minutes');
  // one disappears: looked for again on the next check
  states = states.filter((s) => !s.entity_id.endsWith('load_1m'));
  ha.hits.length = 0;
  await readStates('h1', get, clock + 1000);
  await readStates('h1', get, clock + 2000);
  assert.equal(ha.hits.at(-1), '/api/states');
});

// HA OS answering an administrator over the WebSocket API
function haOs(msg, send) {
  const result = (r) => send({ id: msg.id, type: 'result', success: true, result: r });
  if (msg.type === 'system_health/info') {
    result(null);
    send({ id: msg.id, type: 'event', event: { type: 'initial', data: {
      homeassistant: { info: { installation_type: 'Home Assistant OS', version: '2026.11.3', arch: 'aarch64' } },
      hassio: { info: { board: 'rpi5-64', healthy: true, supported: true } },
      recorder: { info: { database_engine: 'sqlite', estimated_db_size: { type: 'pending' } } },
    } } });
    setTimeout(() => {
      send({ id: msg.id, type: 'event', event: { type: 'update', domain: 'recorder', key: 'estimated_db_size', success: true, data: '812.45 MiB' } });
      send({ id: msg.id, type: 'event', event: { type: 'finish' } });
    }, 20);
  } else if (msg.type === 'supervisor/api') {
    const r = {
      '/host/info': { hostname: 'homeassistant', kernel: '6.6.51-haos-raspi', operating_system: 'Home Assistant OS 16.3' },
      '/core/info': { version: '2026.11.3', version_latest: '2026.12.0', update_available: true },
      '/core/stats': { cpu_percent: 3.21, memory_percent: 9.87, memory_usage: 812e6, memory_limit: 8e9 },
    }[msg.endpoint];
    if (r) result(r);
    else send({ id: msg.id, type: 'result', success: false, error: { code: 'not_found', message: 'nope' } });
  } else send({ id: msg.id, type: 'result', success: false, error: { code: 'unknown_command', message: 'Unknown command.' } });
}

test('over the WebSocket API: what Home Assistant will say, and nothing about admins', async (t) => {
  const ha = await fakeHa({ answer: haOs });
  t.after(ha.close);
  const d = await haSystem({ url: ha.url, token: 'tok', via: 'settings' });
  assert.deepEqual(d.notes, []);
  assert.equal(d.facts['Installation type'], 'Home Assistant OS');
  assert.equal(d.facts.Hostname, 'homeassistant');
  assert.equal(d.facts['Core update'], '2026.12.0');
  assert.equal(d.facts['Database size'], '812.45 MiB', 'a pending value, filled in by an update');
  assert.deepEqual(d.core, { cpu: 3.2, memory: 9.9, usage: 812e6, limit: 8e9 });

  // a token Home Assistant tells nothing: just less, no complaint
  const shy = await fakeHa({ answer: (msg, send) => send({ id: msg.id, type: 'result', success: false, error: { code: 'unauthorized', message: 'Unauthorized' } }) });
  t.after(shy.close);
  assert.deepEqual(await haSystem({ url: shy.url, token: 'tok', via: 'settings' }), { facts: {}, core: null, notes: [] });
  assert.deepEqual((await haSystem({ url: ha.url, token: 'wrong', via: 'settings' })).notes, ['WebSocket API: the token was refused']);
  assert.equal(wsUrl({ url: 'https://ha.example.com:8123', via: 'settings' }), 'wss://ha.example.com:8123/api/websocket');
  assert.equal(wsUrl({ url: 'http://supervisor/core', via: 'addon' }), 'ws://supervisor/core/websocket');
});

test('the instance’s monitor: card text, data, readings, resources, problems', async (t) => {
  let states = SYSMON();
  const ha = await fakeHa({ answer: haOs, states: () => states });
  t.after(ha.close);
  forgetFound();
  setHaServers({ servers: [{ id: 'h1', name: 'Home', url: ha.url, token: 'tok' }] });
  t.after(() => setHaServers({ servers: [] }));
  const m = { id: 7, type: 'ha_entity', timeout: 5, config: { server: 'h1' } };
  const r = await checkHaEntity(m);
  assert.equal(r.ok, true);
  assert.equal(r.msg, 'Home Assistant 2026.11.3 · Home · CPU 12% · Memory 42%');
  assert.deepEqual(r.data.notes, []);
  assert.equal(r.data.homeassistant.facts.Version, '2026.11.3');
  assert.equal(r.data.homeassistant.facts['OS update'], 'no', 'from the update entity');
  assert.deepEqual(resourceValues('ha_entity', r.data), { CPU: 12.3, Memory: 41.7, '/': 26.7, '/media': 71.2, 'Core CPU': 3.2, 'Core memory': 9.9 });

  assert.equal(canRead('sensor', m), true);
  assert.equal(canRead('sensor', { ...m, config: { entityId: 'light.kitchen' } }), false);
  const list = availableReadings(m, r.data, { ping: r.ping, msg: r.msg }, NOW);
  assert.deepEqual(list.slice(2, 6).map((x) => [x.name, x.text]), [['CPU load', 'CPU 12.3%'], ['Memory use', 'Memory 41.7%'], ['Disk /', '/ 26.7% used'], ['Disk /media', '/media 71.2% used']]);
  const temp = list.find((x) => x.group === 'System Monitor' && x.reading.key === 'sensor.system_monitor_processor_temperature');
  assert.deepEqual([temp.reading.label, temp.text], ['Processor temperature', 'Processor temperature: 52.1 °C']);
  assert.ok(!list.some((x) => x.reading.key === 'sensor.system_monitor_processor_use'), 'CPU isn’t listed twice');

  // problems on a sensor and on a fact
  const hot = { config: { readings: [{ source: 'sensor', key: 'sensor.system_monitor_processor_temperature', op: '>=', value: 50 }] } };
  assert.deepEqual(evaluate(hot, r, m, NOW), { state: 'open', value: 'Processor temperature: 52.1 °C', reading: 0 });
  const update = { config: { readings: [{ source: 'fact', key: 'core update', op: 'not-in', values: ['no'] }] } };
  assert.equal(evaluate(update, r, m, NOW).state, 'open');
  const full = { config: { readings: [{ source: 'resource', name: '/media', op: '>=', value: 70 }] } };
  assert.equal(evaluate(full, r, m, NOW).state, 'open');

  // Processor use turned off in Home Assistant: no CPU, and the note says what to enable
  states = states.filter((s) => !s.entity_id.endsWith('processor_use'));
  forgetFound();
  const again = await checkHaEntity(m);
  assert.equal(again.msg, 'Home Assistant 2026.11.3 · Home · Memory 42%');
  assert.deepEqual(again.data.notes, ['Enable Processor use (sensor.system_monitor_processor_use) in the System Monitor integration, for its CPU']);
});
