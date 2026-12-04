import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';
import { checkers } from '../src/checkers/index.js';
import { ZabbixHub, ZabbixClient, apiUrl, atLeast, standardValues, setZabbixHub } from '../src/zabbix.js';
import { evaluate } from '../src/problems.js';
import { exportCsv, importCsv } from '../src/transfer.js';
import { normalizeMonitor } from '../src/validate.js';

// A Zabbix API over HTTP: answers the methods the hub calls from `z`, and
// records every call.
const TOKEN = 'secret-token';
const now = Math.floor(Date.now() / 1000);
const z = {
  version: '7.0.5',
  calls: [],
  hosts: [
    {
      hostid: '101', host: 'web-01', name: 'Web server 01', status: '0', maintenance_status: '0', active_available: '0',
      hostgroups: [{ groupid: '1', name: 'Linux servers' }, { groupid: '2', name: 'Datacenter/Rack 1' }], tags: [{ tag: 'role', value: 'web' }],
      interfaces: [{ type: '1', main: '1', available: '1', error: '', ip: '10.0.0.5', dns: '', port: '10050', useip: '1' }],
    },
    {
      hostid: '102', host: 'printer-03', name: 'Printer', status: '0', maintenance_status: '0', active_available: '0',
      hostgroups: [{ groupid: '3', name: 'Printers' }], tags: [],
      interfaces: [{ type: '2', main: '1', available: '2', error: 'Timeout while connecting to "10.0.0.9:161".', ip: '10.0.0.9', dns: '', port: '161', useip: '1' }],
    },
    {
      hostid: '103', host: 'db-01', name: 'Database', status: '0', maintenance_status: '1', active_available: '0',
      hostgroups: [{ groupid: '1', name: 'Linux servers' }], tags: [],
      interfaces: [{ type: '1', main: '1', available: '1', error: '', ip: '10.0.0.6', dns: '', port: '10050', useip: '1' }],
    },
    {
      hostid: '104', host: 'old-box', name: 'Old box', status: '1', maintenance_status: '0', active_available: '0',
      hostgroups: [], tags: [], interfaces: [],
    },
  ],
  groups: [{ groupid: '1', name: 'Linux servers' }, { groupid: '2', name: 'Datacenter/Rack 1' }, { groupid: '3', name: 'Printers' }],
  problems: [
    { eventid: '9001', objectid: '501', name: 'High CPU utilization', severity: '2', clock: String(now - 600), acknowledged: '0', suppressed: '0', opdata: 'Current: 93 %', tags: [{ tag: 'scope', value: 'performance' }] },
    { eventid: '9002', objectid: '502', name: 'Disk is full', severity: '4', clock: String(now - 60), acknowledged: '1', suppressed: '1', opdata: '', tags: [] },
    { eventid: '9003', objectid: '503', name: 'Unavailable by ICMP ping', severity: '4', clock: String(now - 30), acknowledged: '0', suppressed: '0', opdata: '', tags: [{ tag: 'scope', value: 'availability' }] },
  ],
  triggers: { 501: ['101'], 502: ['103'], 503: ['102'] },
  items: [
    { itemid: '1', hostid: '101', key_: 'system.cpu.util', name: 'CPU utilization', value_type: '0', units: '%', lastvalue: '93.2', lastclock: String(now), state: '0', error: '', tags: [{ tag: 'component', value: 'cpu' }] },
    { itemid: '2', hostid: '101', key_: 'system.cpu.util[,idle]', name: 'CPU idle time', value_type: '0', units: '%', lastvalue: '6.8', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '3', hostid: '101', key_: 'vm.memory.utilization', name: 'Memory utilization', value_type: '0', units: '%', lastvalue: '41.04', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '4', hostid: '101', key_: 'vfs.fs.dependent.size[/,pused]', name: 'FS [/]: Space: Used, in %', value_type: '0', units: '%', lastvalue: '62', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '5', hostid: '101', key_: 'vfs.fs.dependent.size[/var,pused]', name: 'FS [/var]: Space: Used, in %', value_type: '0', units: '%', lastvalue: '88.5', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '6', hostid: '101', key_: 'icmpping', name: 'ICMP ping', value_type: '3', units: '', lastvalue: '1', lastclock: String(now), state: '0', error: '', tags: [], valuemap: { mappings: [{ type: '0', value: '0', newvalue: 'Down' }, { type: '0', value: '1', newvalue: 'Up' }] } },
    { itemid: '7', hostid: '101', key_: 'icmppingsec', name: 'ICMP response time', value_type: '0', units: 's', lastvalue: '0.0123', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '8', hostid: '101', key_: 'service.info[nginx,state]', name: 'nginx: State', value_type: '3', units: '', lastvalue: '0', lastclock: String(now), state: '0', error: '', tags: [], valuemap: { mappings: [{ type: '0', value: '0', newvalue: 'Running' }, { type: '0', value: '6', newvalue: 'Stopped' }] } },
    { itemid: '9', hostid: '101', key_: 'agent.version', name: 'Version of Zabbix agent running', value_type: '1', units: '', lastvalue: '7.0.5', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '10', hostid: '101', key_: 'custom.broken', name: 'Broken', value_type: '0', units: '', lastvalue: '0', lastclock: '0', state: '1', error: 'Unsupported item key.', tags: [] },
    { itemid: '20', hostid: '102', key_: 'icmpping', name: 'ICMP ping', value_type: '3', units: '', lastvalue: '0', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '21', hostid: '102', key_: 'icmppingsec', name: 'ICMP response time', value_type: '0', units: 's', lastvalue: '0', lastclock: String(now), state: '0', error: '', tags: [] },
    { itemid: '30', hostid: '103', key_: 'system.cpu.util', name: 'CPU utilization', value_type: '0', units: '%', lastvalue: '5', lastclock: String(now), state: '0', error: '', tags: [] },
  ],
};

const reply = (id, result) => ({ jsonrpc: '2.0', result, id });
const fail = (id, message, data) => ({ jsonrpc: '2.0', error: { code: -32602, message, data }, id });

function answer(req) {
  const { method, params, id, auth } = req.body;
  z.calls.push({ method, params, bearer: req.headers.authorization, auth });
  if (method === 'apiinfo.version') return reply(id, z.version);
  const token = atLeast(z.version, '6.4') ? req.headers.authorization?.replace(/^Bearer /, '') : auth;
  if (token !== TOKEN) return fail(id, 'Invalid params.', 'Not authorized.');
  const ids = (v) => (v ? new Set([].concat(v).map(String)) : null);
  switch (method) {
    case 'host.get': {
      if (params.countOutput) return reply(id, String(z.hosts.filter((h) => !params.monitored_hosts || h.status === '0').length));
      const want = ids(params.hostids);
      const names = params.filter?.host ? new Set(params.filter.host) : null;
      return reply(id, z.hosts.filter((h) => (!want || want.has(h.hostid)) && (!names || names.has(h.host)))
        .map((h) => (params.selectHostGroups ? h : (({ hostgroups, ...rest }) => ({ ...rest, groups: hostgroups }))(h))));
    }
    case 'hostgroup.get': return reply(id, z.groups);
    case 'problem.get': {
      const want = ids(params.hostids);
      return reply(id, z.problems.filter((p) => z.triggers[p.objectid].some((h) => want.has(h))));
    }
    case 'trigger.get': return reply(id, Object.fromEntries(params.triggerids.map((t) => [t, { triggerid: t, hosts: z.triggers[t].map((h) => ({ hostid: h })) }])));
    case 'item.get': {
      const want = ids(params.hostids);
      return reply(id, z.items.filter((i) => want.has(i.hostid)));
    }
    case 'history.get': return reply(id, [{ clock: String(now - 60), value: '90.1' }, { clock: String(now - 120), value: '88' }]);
    case 'trend.get': return reply(id, [{ clock: String(now - 7200), value_min: '1', value_avg: '2', value_max: '3' }]);
    default: return fail(id, 'Method not found.', method);
  }
}

const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url !== '/zabbix/api_jsonrpc.php') {
      res.statusCode = 404;
      res.end('not here');
      return;
    }
    res.end(JSON.stringify(answer({ body: JSON.parse(data), headers: req.headers })));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const URL_ = `http://127.0.0.1:${server.address().port}/zabbix/`;
after(() => server.close());

const methods = () => z.calls.map((c) => c.method);
const hubWith = (servers) => {
  const hub = new ZabbixHub({ delay: 5 });
  hub.setServers(servers);
  setZabbixHub(hub);
  return hub;
};
const LAB = { id: 'z1', name: 'Lab', url: URL_, token: TOKEN };
const check = (config) => checkers.zabbix({ config: { server: 'z1', ...config } });

test('addresses and versions', () => {
  assert.equal(apiUrl('https://zbx.example.com/'), 'https://zbx.example.com/api_jsonrpc.php');
  assert.equal(apiUrl('https://zbx.example.com/zabbix'), 'https://zbx.example.com/zabbix/api_jsonrpc.php');
  assert.equal(apiUrl('https://zbx.example.com/zabbix/api_jsonrpc.php'), 'https://zbx.example.com/zabbix/api_jsonrpc.php');
  assert.throws(() => apiUrl('zbx.example.com'), /https/);
  assert.ok(atLeast('7.0.5', '6.4'));
  assert.ok(atLeast('6.4', '6.4'));
  assert.ok(!atLeast('6.2.9', '6.4'));
  assert.ok(!atLeast(null, '6.4'));
});

test('the token goes in a header from 6.4 and in the request before', async () => {
  for (const [version, header] of [['7.0.5', true], ['6.0.30', false]]) {
    z.version = version;
    z.calls = [];
    const hub = hubWith([LAB]);
    const s = await hub.status('z1');
    assert.equal(s.version, version);
    assert.equal(s.hosts, 3);
    const authed = z.calls.find((c) => c.method === 'host.get');
    assert.equal(Boolean(authed.bearer), header);
    assert.equal(authed.auth, header ? undefined : TOKEN);
    assert.equal(z.calls[0].bearer, undefined, 'apiinfo.version goes without the token');
    // 6.2 renamed host groups
    await check({ hostId: '101' });
    const hostGet = z.calls.filter((c) => c.method === 'host.get').pop();
    assert.ok(header ? hostGet.params.selectHostGroups : hostGet.params.selectGroups);
  }
  z.version = '7.0.5';
  hubWith([{ ...LAB, token: 'wrong' }]);
  await assert.rejects(check({ hostId: '101' }), /token was refused/);
  hubWith([{ ...LAB, url: URL_.replace('/zabbix/', '/elsewhere/') }]);
  await assert.rejects(check({ hostId: '101' }), /HTTP 404/);
  hubWith([]);
  await assert.rejects(check({ hostId: '101' }), /No Zabbix server is set up/);
});

test('checks that arrive together share one round of API calls', async () => {
  hubWith([LAB]);
  z.calls = [];
  const results = await Promise.all([check({ hostId: '101' }), check({ hostId: '102' }), check({ host: 'db-01' }), check({ hostId: '999', host: 'nope' })]);
  assert.deepEqual(methods(), ['apiinfo.version', 'host.get', 'host.get', 'problem.get', 'trigger.get', 'item.get']);
  assert.deepEqual(results.map((r) => r.ok), [true, false, true, false]);
  assert.equal(results[3].msg, 'Zabbix has no host “nope”');
});

test('up, down, and what the card says', async () => {
  hubWith([LAB]);
  // a warning problem: up, and the card names it
  const web = await check({ hostId: '101' });
  assert.equal(web.ok, true);
  assert.equal(web.msg, '1 problem: High CPU utilization');
  assert.equal(web.ping, 12.3);
  assert.deepEqual(web.data.host.groups, ['Datacenter/Rack 1', 'Linux servers']);
  assert.equal(web.data.zabbix.url, URL_);
  assert.deepEqual(web.data.summary.disks.map((d) => d.name), ['/var', '/']);
  assert.deepEqual(web.data.down, { tag: 'scope:availability', names: [], interfaces: true, severity: 'none' }, 'the default rule');
  // unreachable: down with Zabbix's own error, whatever the problems say
  const printer = await check({ hostId: '102' });
  assert.equal(printer.ok, false);
  assert.match(printer.msg, /^Zabbix can’t reach it: Timeout while connecting/);
  assert.equal(printer.ping, undefined, 'a failed ping has no response time');
  // the rule is the server's: reachability off, its availability-tagged problem still counts...
  hubWith([{ ...LAB, down: { interfaces: false } }]);
  assert.equal((await check({ hostId: '102' })).msg, 'Unavailable by ICMP ping');
  // ...unless the tag is off too; then only a severity does
  hubWith([{ ...LAB, down: { interfaces: false, tag: '' } }]);
  assert.equal((await check({ hostId: '102' })).ok, true);
  hubWith([{ ...LAB, down: { interfaces: false, tag: '', severity: 'high' } }]);
  assert.equal((await check({ hostId: '102' })).msg, 'High: Unavailable by ICMP ping');
  // warnings counting as down
  hubWith([{ ...LAB, down: { severity: 'warning' } }]);
  const strict = await check({ hostId: '101' });
  assert.equal(strict.ok, false);
  assert.equal(strict.msg, 'Warning: High CPU utilization');
  // by name instead of by tag: whole names, any case, * for anything
  hubWith([{ ...LAB, down: { interfaces: false, tag: '', names: ['unavailable by icmp PING'] } }]);
  assert.equal((await check({ hostId: '102' })).msg, 'Unavailable by ICMP ping');
  assert.equal((await check({ hostId: '101' })).ok, true, 'other problems don’t count');
  hubWith([{ ...LAB, down: { interfaces: false, tag: '', names: ['Unavailable'] } }]);
  assert.equal((await check({ hostId: '102' })).ok, true, 'a part of the name isn’t enough');
  hubWith([{ ...LAB, down: { interfaces: false, tag: '', names: ['Unavailable by *'] } }]);
  assert.equal((await check({ hostId: '102' })).ok, false);
  hubWith([{ ...LAB, down: { interfaces: false, tag: '', names: ['High CPU (utilization)', 'High CPU *'] } }]);
  assert.equal((await check({ hostId: '101' })).msg, 'High CPU utilization', 'brackets are plain text, the wildcard matches');
  // a tag name alone takes any value (web-01's problem is scope:performance)
  hubWith([{ ...LAB, down: { tag: 'Scope' } }]);
  assert.equal((await check({ hostId: '101' })).msg, 'High CPU utilization');
  hubWith([LAB]);
  // a suppressed problem (maintenance) doesn't count
  const db = await check({ hostId: '103' });
  assert.equal(db.ok, true);
  assert.equal(db.msg, 'In maintenance · CPU 5%');
  // disabled in Zabbix
  const old = await check({ hostId: '104' });
  assert.equal(old.ok, false);
  assert.match(old.msg, /Disabled in Zabbix/);
  // the server itself
  const self = await check({});
  assert.equal(self.ok, true);
  assert.equal(self.msg, 'Zabbix 7.0.5 · 3 hosts monitored');
});

test('standard values come from the keys Zabbix templates use', () => {
  const it = (key, value, extra = {}) => ({ key, name: key, value, ...extra });
  assert.equal(standardValues([it('system.cpu.util[,idle]', 90), it('system.cpu.util[,user]', 7)]).cpu, null);
  assert.equal(standardValues([it('system.cpu.util[hrProcessorLoad.1]', 10), it('system.cpu.util[hrProcessorLoad.2]', 30), it('system.cpu.util[,idle]', 80)]).cpu, 20);
  assert.equal(standardValues([it('vm.memory.size[pused]', 51.26)]).memory, 51.3);
  assert.equal(standardValues([it('vm.memory.util', 20), it('vm.memory.utilization', 30)]).memory, 30);
  assert.deepEqual(standardValues([it('vfs.fs.size[C:,pused]', 70), it('vfs.fs.dependent.size[/,pused]', 80)]).disks, [{ name: '/', value: 80 }, { name: 'C:', value: 70 }]);
  assert.equal(standardValues([it('icmpping', 0), it('icmppingsec', 0)]).ping, null);
  assert.equal(standardValues([it('system.cpu.util', 5, { error: 'Not supported' })]).cpu, null);
  assert.equal(standardValues([it('system.hw.uptime[hrSystemUptime.0]', 3600)]).uptime, 3600);
});

test('problem definitions read Zabbix items', async () => {
  hubWith([LAB]);
  const web = await check({ hostId: '101' });
  const p = (readings) => ({ config: { readings } });
  assert.deepEqual(evaluate(p([{ source: 'cpu', op: '>=', value: 90 }]), web), { state: 'open', value: 'CPU 93.2%', reading: 0 });
  assert.deepEqual(evaluate(p([{ source: 'disk', op: '>=', value: 90 }]), web), { state: 'ok', value: '/var 88.5% full', reading: 0 });
  assert.deepEqual(evaluate(p([{ source: 'memory', op: '>', value: 40 }]), web), { state: 'open', value: 'Memory 41%', reading: 0 });
  // value maps name the value; text values compare as text
  assert.deepEqual(evaluate(p([{ source: 'item', key: 'service.info[nginx,state]', op: 'not-in', values: [0] }]), web), { state: 'ok', value: 'Running (0)', reading: 0 });
  assert.deepEqual(evaluate(p([{ source: 'item', key: 'agent.version', op: 'in', values: ['7.0.5'] }]), web), { state: 'open', value: '7.0.5', reading: 0 });
  // an OID or an unsupported item isn't there: the next reading answers
  assert.deepEqual(evaluate(p([{ source: 'oid', oid: '1.3.6.1.2.1.1.3.0', op: '>', value: 1 }, { source: 'item', key: 'custom.broken', op: '>', value: 1 }, { source: 'item', key: 'icmppingsec', op: '>', value: 0.01 }]), web),
    { state: 'open', value: '12.3 ms', reading: 2 });
});

// ---- routes -----------------------------------------------------------------------------

function setup() {
  const store = new Store(':memory:');
  const sent = [];
  const engine = new Engine({
    store, checkers, notify: async (c, a) => { sent.push(a); return []; }, schedule: () => null, cancel: () => {}, jitter: () => 0.5,
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const zabbix = new ZabbixHub({ delay: 5 });
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }), zabbix });
  const call = (method, path, body) => handle({ method }, new URL(`http://x${path}`), body);
  engine.reload();
  return { store, engine, call, sent };
}

test('servers: tested before they are saved, and the token stays here', async () => {
  const { call } = setup();
  await assert.rejects(call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: 'wrong' }), (e) => e.status === 400 && /token was refused/.test(e.message));
  await assert.rejects(call('POST', '/api/zabbix/servers', { name: 'Lab', url: 'zabbix.local', token: TOKEN }), /https/);
  const r = await call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  assert.deepEqual(r.test, { version: '7.0.5', hosts: 4 });
  assert.equal(JSON.stringify(await call('GET', '/api/zabbix')).includes(TOKEN), false);
  const s = (await call('GET', '/api/zabbix')).servers[0];
  assert.equal(s.hasToken, true);
  await assert.rejects(call('POST', '/api/zabbix/servers', { name: 'lab', url: URL_, token: TOKEN }), /has that name/);
  // a rename keeps the token and isn't tested again
  z.calls = [];
  await call('PUT', `/api/zabbix/servers/${s.id}`, { name: 'Lab 2' });
  assert.equal(z.calls.length, 0);
  const t = await call('POST', '/api/zabbix/test', { id: s.id });
  assert.equal(t.version, '7.0.5');
});

test('hosts become monitors supplied by the server, tagged with their groups', async () => {
  const { call, store, engine } = setup();
  const { id: sid } = await call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  const list = await call('GET', `/api/zabbix/servers/${sid}/hosts`);
  assert.deepEqual(list.hosts.map((h) => [h.host, h.available, h.groupIds.length, h.monitorIds.length]),
    [['web-01', 'up', 2, 0], ['printer-03', 'down', 1, 0], ['db-01', 'up', 1, 0], ['old-box', 'unknown', 0, 0]]);
  assert.equal(list.groups.length, 3);

  const r = await call('POST', '/api/zabbix/import', { server: sid, hostIds: ['101', '102'], parentId: 'new', groupTags: true, interval: 120 });
  assert.equal(r.created.length, 2);
  // the server's own monitor is made, and supplies them: it isn't their parent
  assert.equal(r.parentId, null);
  assert.equal(r.sourceNew, true);
  const parent = store.getMonitor(r.sourceId);
  assert.deepEqual([parent.name, parent.type, parent.config], ['Lab', 'zabbix', { server: sid }]);
  const web = store.getMonitor(r.created[0]);
  assert.deepEqual(web.config, { server: sid, hostId: '101', host: 'web-01' });
  assert.equal(web.interval, 120);
  assert.equal(web.timeout, 30);
  assert.deepEqual(engine.graph.parentsOf(web.id), []);
  assert.equal(engine.supplier.get(web.id), parent.id);
  const tagName = new Map(store.listTags().map((t) => [t.id, t.name]));
  assert.deepEqual(store.monitorTagIds(web.id).map((t) => tagName.get(t)).sort(), ['Datacenter/Rack 1', 'Linux servers']);
  // logged as one action
  const [action] = (await call('GET', '/api/actions')).actions;
  assert.equal(action.summary, 'Added 2 Zabbix hosts from Lab');

  // added hosts are marked, and skipped when picked again
  const again = await call('GET', `/api/zabbix/servers/${sid}/hosts`);
  assert.deepEqual(again.serverMonitors, [parent.id]);
  assert.deepEqual(again.hosts.find((h) => h.id === '101').monitorIds, [web.id]);
  // its source can't be its parent too
  await assert.rejects(call('POST', '/api/monitors/move', { moves: [{ id: web.id }], toParentId: parent.id }), /Lab supplies Web server 01 already/);
  const r2 = await call('POST', '/api/zabbix/import', { server: sid, hostIds: ['101', '103'], groupTags: true });
  assert.deepEqual(r2.skipped, ['Web server 01']);
  assert.equal(r2.sourceNew, false, 'the server’s monitor is there already');
  assert.deepEqual(store.listTags().map((t) => t.name).sort(), ['Datacenter/Rack 1', 'Linux servers', 'Printers'], 'no second tag for a group seen before');

  // checks: the printer is down (unreachable); everything under the server works
  for (const m of store.listMonitors()) await engine.check(m.id);
  await engine.idle();
  const st = await call('GET', '/api/state');
  const statusOf = (name) => st.monitors.find((m) => m.name === name).status;
  assert.equal(statusOf('Lab'), 'up');
  assert.equal(statusOf('Web server 01'), 'up');
  assert.equal(statusOf('Printer'), 'down');
  assert.equal(statusOf('Database'), 'up');

  // the server can't go while monitors read from it
  await assert.rejects(call('DELETE', `/api/zabbix/servers/${sid}`), /4 monitors still read from Lab/);

  // history: only this host's own numbers
  const h = await call('GET', `/api/monitors/${web.id}/zabbix/history?item=1`);
  assert.deepEqual(h.points.map((p) => p[1]), [88, 90.1]);
  assert.equal(h.units, '%');
  const tr = await call('GET', `/api/monitors/${web.id}/zabbix/history?item=1&from=${Date.now() - 7 * 86400000}`);
  assert.equal(tr.trend, true);
  await assert.rejects(call('GET', `/api/monitors/${web.id}/zabbix/history?item=20`), (e) => e.status === 404);
  await assert.rejects(call('GET', `/api/monitors/${web.id}/zabbix/history?item=9`), /Only numbers/);
});

test('a value problem watches Zabbix monitors and opens on an item', async () => {
  const { call, store, engine } = setup();
  const { id: sid } = await call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  const { created: [web] } = await call('POST', '/api/zabbix/import', { server: sid, hostIds: ['101'] });
  const def = await call('POST', '/api/problems', { name: 'CPU busy', severity: 'warning', config: { readings: [{ source: 'item', key: 'system.cpu.util', op: '>=', value: 90 }] } });
  await assert.rejects(call('POST', '/api/problems', { name: 'x', config: { readings: [{ source: 'item', op: '>', value: 1 }] } }), /item key/);
  await engine.check(web);
  await engine.idle();
  const watch = await call('GET', `/api/monitors/${web}/problems`);
  assert.equal(watch[0].state, 'open');
  assert.equal(watch[0].value, '93.2%');
  const alert = (await call('GET', '/api/alerts')).find((a) => a.kind === 'problem');
  assert.deepEqual([alert.monitorId, alert.title], [web, 'Warning: Web server 01 – CPU busy']);
  const cov = (await call('GET', '/api/problems')).find((p) => p.id === def.id).coverage;
  assert.deepEqual(cov.monitors.map((x) => x.monitorId), [web]);
  assert.ok(store.getMonitorData(web).data.items.length > 5);
});

test('CSV names the server, so another install finds its own', async () => {
  const a = setup();
  const { id: sid } = await a.call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  await a.call('POST', '/api/zabbix/import', { server: sid, hostIds: ['101'], parentId: 'new' });
  const csv = exportCsv(a.store);
  assert.match(csv, /,Lab,web-01,101(,|\n|$)/);
  assert.ok(!csv.includes(sid));

  const b = setup();
  const { id: other } = await b.call('POST', '/api/zabbix/servers', { name: 'LAB', url: URL_, token: TOKEN });
  const res = importCsv(b.store, csv, { mode: 'create' });
  assert.equal(res.errors?.length ?? 0, 0);
  const web = b.store.listMonitors().find((m) => m.config.host === 'web-01');
  assert.deepEqual(web.config, { server: other, hostId: '101', host: 'web-01' });
  // a 0.27 file's per-host down settings are ignored, with a warning
  const old = 'name,type,zabbix_server,zabbix_host,zabbix_availability,zabbix_severity\nOld,zabbix,LAB,db-01,false,high';
  const res3 = importCsv(b.store, old, { mode: 'create' });
  assert.match(res3.warnings.map((w) => w.message).join(), /"zabbix_severity" column is ignored: .*Settings → Sources/);
  assert.deepEqual(b.store.listMonitors().find((m) => m.name === 'Old').config, { server: other, host: 'db-01' });
  // a server that isn't there yet: kept by name, with a warning
  const c = setup();
  const res2 = importCsv(c.store, csv, { mode: 'create' });
  assert.match(res2.warnings.map((w) => w.message).join(), /no Zabbix server called "Lab"/);
});

test('a Zabbix that refuses the connection says so', async () => {
  // localhost has two addresses (IPv4 and IPv6): when both refuse, Node
  // throws an error with no message of its own
  const client = new ZabbixClient({ url: 'http://localhost:1/', token: 't' });
  await assert.rejects(client.raw('apiinfo.version', {}, { auth: false }), /^Error: Zabbix API: (Connection refused \(localhost:1\)|connect ECONNREFUSED)/);
});

test('down rules are the server’s, saved with it and taken from 0.27 monitors', async () => {
  const { call } = setup();
  const { id } = await call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  assert.deepEqual((await call('GET', '/api/zabbix')).servers[0].down, { tag: 'scope:availability', names: [], interfaces: true, severity: 'none' });
  z.calls = [];
  await call('PUT', `/api/zabbix/servers/${id}`, { down: { tag: '', names: '  Unavailable by ICMP   ping\n\nunavailable by icmp ping\nZabbix agent is not available ' } });
  assert.deepEqual((await call('GET', '/api/zabbix')).servers[0].down.names, ['Unavailable by ICMP ping', 'Zabbix agent is not available'], 'names: trimmed, squeezed, one of each');
  await call('PUT', `/api/zabbix/servers/${id}`, { down: { tag: ' scope : availability ', interfaces: false, severity: 'high' } });
  assert.equal(z.calls.length, 0, 'a new rule needs no connection test');
  assert.deepEqual((await call('GET', '/api/zabbix')).servers[0].down, { tag: 'scope:availability', names: [], interfaces: false, severity: 'high' });

  // 0.27 kept it per monitor: a server without a rule takes what most of its monitors had
  const store = new Store(':memory:');
  store.setSetting('zabbix', { servers: [{ ...LAB }] });
  for (const [host, c] of [['a', { availability: false, severity: 'high' }], ['b', { availability: false, severity: 'high' }], ['c', {}]]) {
    store.createMonitor(normalizeMonitor({ name: host, type: 'zabbix', config: { server: 'z1', host, ...c }, interval: 60 }));
  }
  const engine = new Engine({ store, checkers, notify: async () => [], schedule: () => null, cancel: () => {}, jitter: () => 0.5 });
  createApi({ store, engine, icons: { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} }, auth: new Auth({ store, mode: 'off' }), zabbix: new ZabbixHub({ delay: 5 }) });
  assert.deepEqual(store.getSetting('zabbix').servers[0].down, { tag: 'scope:availability', names: [], interfaces: false, severity: 'high' });
});

test('items pinned to a host’s page are display settings, kept by CSV', async () => {
  const { call, store, engine } = setup();
  const { id: sid } = await call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  const r = await call('POST', '/api/zabbix/import', { server: sid, hostIds: ['101'], parentId: null });
  const id = r.created[0];
  await engine.check(id);
  await engine.idle();
  const at = store.getMonitorData(id).at;
  const shown = await call('PUT', `/api/monitors/${id}/display`, { items: ['system.cpu.util', 'icmpping'] });
  assert.deepEqual(shown.items, ['system.cpu.util', 'icmpping']);
  assert.deepEqual((await call('GET', `/api/monitors/${id}/data`)).display.items, ['system.cpu.util', 'icmpping']);
  assert.equal(store.getMonitorData(id).at >= at, true, 'the snapshot is kept');
  await assert.rejects(call('PUT', `/api/monitors/${id}/display`, { items: 'icmpping' }), /list of Zabbix item keys/);
  // a monitor with nothing to arrange
  const ping = await call('POST', '/api/monitors', { name: 'P', type: 'ping', config: { host: '127.0.0.1' } });
  await assert.rejects(call('PUT', `/api/monitors/${ping.id}/display`, { items: [] }), /no data to arrange/);
  // CSV: zabbix_items, both ways
  const csv = exportCsv(store);
  assert.match(csv, /system\.cpu\.util \| icmpping/);
  const b = setup();
  await b.call('POST', '/api/zabbix/servers', { name: 'Lab', url: URL_, token: TOKEN });
  importCsv(b.store, csv, { mode: 'create' });
  assert.deepEqual(b.store.listMonitors().find((m) => m.config.host === 'web-01').config.items, ['system.cpu.util', 'icmpping']);
});
