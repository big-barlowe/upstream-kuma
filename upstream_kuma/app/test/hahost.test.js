// A Home Assistant instance's own monitor reads the machine it runs on over
// the WebSocket API: CPU and memory (hardware), system health, and on HA OS
// the Supervisor's host, OS, Core and update info. Non-admin tokens and
// Container installs get what they can, with notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHa } from './fake-ha.js';
import { haSystem, wsUrl } from '../src/haws.js';
import { checkHaEntity, setHaServers } from '../src/checkers/homeassistant.js';
import { availableReadings, evaluate } from '../src/problems.js';
import { resourceValues } from '../src/resources.js';
import { canRead } from '../public/js/readings.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const BOOT_US = (NOW - 3 * 86400000) * 1000;

// What HA OS on a Raspberry Pi answers (an admin's token).
function haOs(msg, send) {
  const result = (r) => send({ id: msg.id, type: 'result', success: true, result: r });
  const fail = (code, message) => send({ id: msg.id, type: 'result', success: false, error: { code, message } });
  if (msg.type === 'hardware/subscribe_system_status') {
    result(null);
    setTimeout(() => send({ id: msg.id, type: 'event', event: { cpu_percent: 12.3, memory_used_percent: 41.7, memory_used_mb: 3330, memory_free_mb: 4660, timestamp: '2026-12-04T12:00:00+00:00' } }), 30);
  } else if (msg.type === 'system_health/info') {
    result(null);
    send({ id: msg.id, type: 'event', event: { type: 'initial', data: {
      homeassistant: { info: { installation_type: 'Home Assistant OS', version: '2026.11.3', arch: 'aarch64', python_version: '3.13.2', timezone: 'Europe/London', os_name: 'Linux' } },
      hassio: { info: { board: 'rpi5-64', disk_total: 116.7, disk_used: 23.4, healthy: true, supported: true, supervisor_version: 'supervisor-2026.11.2', host_connectivity: { type: 'pending' } } },
      recorder: { info: { database_engine: 'sqlite', database_version: '3.47.0', estimated_db_size: { type: 'pending' } } },
    } } });
    setTimeout(() => {
      send({ id: msg.id, type: 'event', event: { type: 'update', domain: 'recorder', key: 'estimated_db_size', success: true, data: '812.45 MiB' } });
      send({ id: msg.id, type: 'event', event: { type: 'finish' } });
    }, 20);
  } else if (msg.type === 'supervisor/api') {
    const r = {
      '/host/info': { hostname: 'homeassistant', kernel: '6.6.51-haos-raspi', operating_system: 'Home Assistant OS 16.3', disk_total: 116.7, disk_used: 23.4, boot_timestamp: BOOT_US, virtualization: '' },
      '/os/info': { version: '16.3', version_latest: '16.3', update_available: false, board: 'rpi5-64' },
      '/core/info': { version: '2026.11.3', version_latest: '2026.12.0', update_available: true, arch: 'aarch64' },
      '/supervisor/info': { version: '2026.11.2', version_latest: '2026.11.2', update_available: false, healthy: true, supported: true },
      '/core/stats': { cpu_percent: 3.21, memory_percent: 9.87, memory_usage: 812e6, memory_limit: 8e9 },
    }[msg.endpoint];
    if (r) result(r);
    else fail('not_found', 'nope');
  } else fail('unknown_command', 'Unknown command.');
}

test('HA OS: the machine, Core, versions and updates', async (t) => {
  const ha = await fakeHa({ answer: haOs });
  t.after(ha.close);
  const d = await haSystem({ url: ha.url, token: 'tok', via: 'settings' }, { now: NOW });
  assert.deepEqual(d.notes, []);
  assert.deepEqual(d.summary, { cpu: 12.3, memory: 41.7, disks: [{ name: 'Disk', value: 20.1, used: 23.4e9, size: 116.7e9 }], uptime: 3 * 86400 });
  assert.deepEqual(d.status, { cpu: 12.3, memory: 41.7, usedMb: 3330, freeMb: 4660 });
  assert.deepEqual(d.core, { cpu: 3.2, memory: 9.9, usage: 812e6, limit: 8e9 });
  const f = d.homeassistant.facts;
  assert.equal(f.Version, '2026.11.3');
  assert.equal(f['Installation type'], 'Home Assistant OS');
  assert.equal(f['Operating system'], 'Home Assistant OS 16.3');
  assert.equal(f.Board, 'rpi5-64');
  assert.equal(f.Hostname, 'homeassistant');
  assert.equal(f['Core update'], '2026.12.0');
  assert.equal(f['OS update'], 'no');
  assert.equal(f.Healthy, 'yes');
  assert.equal(f['Database size'], '812.45 MiB', 'a pending value, filled in by an update');
  assert.equal(f['Core CPU'], 3.2);
  assert.equal('Virtualization' in f, false, 'blank facts are left out');
});

test('a Container install with a non-admin token: what it can, and why not the rest', async (t) => {
  const ha = await fakeHa({
    answer: (msg, send) => {
      if (msg.type === 'system_health/info') {
        send({ id: msg.id, type: 'result', success: true, result: null });
        send({ id: msg.id, type: 'event', event: { type: 'initial', data: { homeassistant: { info: { installation_type: 'Home Assistant Container', version: '2026.11.3' } } } } });
        send({ id: msg.id, type: 'event', event: { type: 'finish' } });
      } else if (msg.type === 'hardware/subscribe_system_status') {
        send({ id: msg.id, type: 'result', success: false, error: { code: 'unauthorized', message: 'Unauthorized' } });
      } else send({ id: msg.id, type: 'result', success: false, error: { code: 'unknown_command', message: 'Unknown command.' } });
    },
  });
  t.after(ha.close);
  const d = await haSystem({ url: ha.url, token: 'tok', via: 'settings' }, { now: NOW });
  assert.deepEqual(d.notes, ['CPU and memory: Home Assistant only tells an administrator (use an admin’s long-lived token)']);
  assert.deepEqual(d.homeassistant.facts, { Version: '2026.11.3', 'Installation type': 'Home Assistant Container' });
  assert.deepEqual(d.summary, { cpu: null, memory: null, disks: [], uptime: null });
  assert.equal(d.core, null);

  // a refused token, and nothing there at all
  const bad = await haSystem({ url: ha.url, token: 'wrong', via: 'settings' });
  assert.deepEqual(bad.notes, ['WebSocket API: the token was refused']);
  const gone = await haSystem({ url: 'http://127.0.0.1:1', token: 'tok', via: 'settings' }, { timeoutMs: 2000 });
  assert.match(gone.notes[0], /^WebSocket API: couldn’t connect to ws:\/\/127\.0\.0\.1:1/);
  // a subscription that never sends: no reading in time
  assert.equal(wsUrl({ url: 'https://ha.example.com:8123', via: 'settings' }), 'wss://ha.example.com:8123/api/websocket');
  assert.equal(wsUrl({ url: 'http://supervisor/core', via: 'addon' }), 'ws://supervisor/core/websocket');
});

test('the instance’s monitor: card text, data, readings, resources, problems', async (t) => {
  const ha = await fakeHa({ answer: haOs });
  t.after(ha.close);
  setHaServers({ servers: [{ id: 'h1', name: 'Home', url: ha.url, token: 'tok' }] });
  t.after(() => setHaServers({ servers: [] }));
  const m = { id: 7, type: 'ha_entity', timeout: 5, config: { server: 'h1' } };
  const r = await checkHaEntity(m);
  assert.equal(r.ok, true);
  assert.equal(r.msg, 'Home Assistant 2026.11.3 · Home · CPU 12% · Memory 42%');
  assert.deepEqual(resourceValues('ha_entity', r.data), { CPU: 12.3, Memory: 41.7, Disk: 20.1, 'Core CPU': 3.2, 'Core memory': 9.9 });

  // readings: the machine and the facts; not an entity's state
  assert.equal(canRead('cpu', m), true);
  assert.equal(canRead('fact', m), true);
  assert.equal(canRead('state', m), false);
  assert.equal(canRead('cpu', { ...m, config: { entityId: 'sensor.x' } }), false);
  const list = availableReadings(m, r.data, { ping: r.ping, msg: r.msg }, NOW);
  assert.deepEqual(list.slice(2, 5).map((x) => [x.name, x.text]), [['CPU load', 'CPU 12.3%'], ['Memory use', 'Memory 41.7%'], ['Disk', 'Disk 20.1% used']]);
  assert.match(list[5].text, /^up 3 days/, 'uptime from the boot time (the check uses the real clock)');
  assert.ok(list.some((x) => x.group === 'Home Assistant' && x.name === 'Core update' && x.value === '2026.12.0'));

  // "an update is available" and "the disk is filling" as problems
  const update = { config: { readings: [{ source: 'fact', key: 'core update', op: 'not-in', values: ['no'] }] } };
  assert.deepEqual(evaluate(update, r, m, NOW), { state: 'open', value: 'Core update: 2026.12.0', reading: 0 });
  const disk = { config: { readings: [{ source: 'disk', op: '>=', value: 80 }] } };
  assert.equal(evaluate(disk, r, m, NOW).state, 'ok');
});
