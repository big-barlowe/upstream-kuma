// Zabbix: Upstream Kuma as a front end over hosts a Zabbix server already
// monitors. Zabbix keeps checking them; a `zabbix` monitor reads what it
// found (is the host reachable, its open problems, its items' latest values)
// through the JSON-RPC API, and the hierarchy, alerts and problem definitions
// work on that as on any other monitor.
//
// Servers are settings key `zabbix` ({ servers: [{ id, name, url, token,
// ignoreTls }] }); the token never leaves the server. ZabbixHub (one, set by
// createApi like the MIB library) keeps a client per server and batches the
// checks: every check that asks within BATCH_MS shares one host.get,
// problem.get and item.get.

import crypto from 'node:crypto';
import { request as httpRequest } from './checkers/http.js';

// Zabbix's severities, 0-5, and the names config and CSV use for them.
export const SEVERITIES = ['notclassified', 'information', 'warning', 'average', 'high', 'disaster'];
export const SEVERITY_LABEL = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
// A down rule's `severity`: down while a problem at least this bad is open
// ('none': severity alone never makes a host down).
export const DOWN_SEVERITIES = ['none', ...SEVERITIES.slice(1)];

// When a host from a server counts as down: a server's `down`, set in
// Settings → Sources for every host it has. Any one is enough:
// - `tag`: an open problem with this tag ("scope:availability", which
//   Zabbix's own templates put on triggers such as "Unavailable by ICMP
//   ping" and "Zabbix agent is not available"; "scope" alone takes any
//   value; blank = off);
// - `interfaces`: Zabbix can't reach its main interfaces (passive agent,
//   SNMP, IPMI, JMX; hosts with none of those are never "unreachable");
// - `names`: an open problem with one of these names (whole name, not
//   case-sensitive, `*` = anything: "Interface *: Link down"), for when a
//   tag is too broad (templates also tag some interface problems
//   scope:availability);
// - `severity`: an open problem at least this bad.
// Suppressed problems (maintenance) never count.
export const DOWN_DEFAULT = { tag: 'scope:availability', names: [], interfaces: true, severity: 'none' };
export const MAX_DOWN_NAMES = 20;
export function normalizeDown(d) {
  const x = d && typeof d === 'object' ? d : {};
  const list = Array.isArray(x.names) ? x.names : typeof x.names === 'string' ? x.names.split('\n') : [];
  const names = [];
  for (const n of list) {
    const v = String(n ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (v && !names.some((y) => y.toLowerCase() === v.toLowerCase())) names.push(v);
  }
  return {
    tag: String(x.tag ?? DOWN_DEFAULT.tag).trim().replace(/\s*:\s*/, ':').slice(0, 200),
    names: names.slice(0, MAX_DOWN_NAMES),
    interfaces: x.interfaces !== false && x.interfaces !== 'false',
    severity: DOWN_SEVERITIES.includes(x.severity) ? x.severity : 'none',
  };
}
// A problem's name against a rule's names: whole name, not case-sensitive
// (spaces squeezed), `*` matching anything.
export function hasName(name, names) {
  if (!names?.length) return false;
  const n = String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return names.some((w) => new RegExp(`^${w.toLowerCase().split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(n));
}
// A problem's tags ("tag:value" or "tag") against a rule's: "tag:value"
// matches exactly, "tag" any value of it. Not case-sensitive.
export function hasTag(tags, want) {
  const w = String(want ?? '').toLowerCase();
  if (!w) return false;
  return (tags ?? []).some((t) => {
    const x = String(t).toLowerCase();
    return w.includes(':') ? x === w : x.split(':')[0] === w;
  });
}

const BATCH_MS = 150;
const ITEM_CHUNK = 25; // hosts per item.get
const MAX_ITEMS = 3000; // per host
const MAX_TEXT = 500; // a text item's value is cut to this
const MAX_REPLY = 64 * 1024 * 1024;
export const CALL_TIMEOUT = 25000;

const INTERFACE = { 1: 'agent', 2: 'snmp', 3: 'ipmi', 4: 'jmx' };
const AVAILABLE = { 0: 'unknown', 1: 'up', 2: 'down' };

// The JSON-RPC endpoint from what someone pastes: the frontend's address
// (with or without a path) or the endpoint itself.
export function apiUrl(url) {
  const u = String(url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(u)) throw new Error('The address must start with https:// (or http://)');
  return /\/api_jsonrpc\.php$/i.test(u) ? u : `${u}/api_jsonrpc.php`;
}

// The frontend's address (for links), from the same.
export const frontendUrl = (url) => `${apiUrl(url).replace(/\/api_jsonrpc\.php$/i, '')}/`;

// "6.4.2" >= "6.4"
export function atLeast(version, want) {
  const a = String(version).split('.').map(Number);
  const b = String(want).split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  }
  return true;
}

export class ZabbixError extends Error {}

export class ZabbixClient {
  // server: { url, token, ignoreTls }
  constructor(server, { request = httpRequest } = {}) {
    this.server = server;
    this.request = request;
    this.version = null;
    this.seq = 0;
  }

  async raw(method, params, { auth = true, timeoutMs = CALL_TIMEOUT } = {}) {
    const body = { jsonrpc: '2.0', method, params, id: ++this.seq };
    const headers = { 'Content-Type': 'application/json-rpc', Accept: 'application/json' };
    if (auth) {
      if (!this.server.token) throw new ZabbixError('No API token set for this Zabbix server');
      // 6.4 takes the token as a header and 7.2 only that way; before 6.4 it
      // goes in the request.
      if (atLeast(this.version, '6.4')) headers.Authorization = `Bearer ${this.server.token}`;
      else body.auth = this.server.token;
    }
    let res;
    try {
      res = await this.request(apiUrl(this.server.url), {
        method: 'POST', headers, body: JSON.stringify(body), ignoreTls: Boolean(this.server.ignoreTls), timeoutMs, maxBody: MAX_REPLY,
      });
    } catch (err) {
      throw new ZabbixError(`Zabbix API: ${err.message}`);
    }
    if (res.size > MAX_REPLY) throw new ZabbixError('Zabbix API: the reply is too big');
    if (res.code !== 200) throw new ZabbixError(`Zabbix API: HTTP ${res.code}${res.code === 404 ? ' (is that the Zabbix frontend’s address?)' : ''}`);
    let json;
    try {
      json = JSON.parse(res.body.toString('utf8'));
    } catch {
      throw new ZabbixError('Zabbix API: the reply isn’t JSON (is that the Zabbix frontend’s address?)');
    }
    if (json.error) {
      const e = json.error;
      const text = [e.message, e.data].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      throw new ZabbixError(`Zabbix API: ${/not authori[sz]ed|session terminated/i.test(text) ? 'the API token was refused (wrong, expired or disabled)' : text || 'error'}`);
    }
    return json.result;
  }

  // apiinfo.version, once (it decides how the token is sent).
  async ready(opts) {
    if (!this.version) this.version = String(await this.raw('apiinfo.version', [], { ...opts, auth: false }));
    return this.version;
  }

  async call(method, params, opts) {
    await this.ready(opts);
    return this.raw(method, params, opts);
  }

  // Host groups changed their API name in 6.2.
  get groupsParam() {
    return atLeast(this.version, '6.2') ? 'selectHostGroups' : 'selectGroups';
  }
}

// ---- turning API objects into a snapshot -------------------------------------------

const ms = (s) => (Number(s) > 0 ? Number(s) * 1000 : null);

function hostOf(h) {
  const groups = (h.hostgroups ?? h.groups ?? []).map((g) => g.name).sort();
  return {
    id: String(h.hostid),
    host: h.host,
    name: h.name || h.host,
    monitored: String(h.status) === '0',
    maintenance: String(h.maintenance_status) === '1',
    groups,
    tags: (h.tags ?? []).map((t) => ({ tag: t.tag, value: t.value ?? '' })),
    interfaces: (h.interfaces ?? []).map((i) => ({
      type: INTERFACE[i.type] ?? String(i.type),
      main: String(i.main) === '1',
      address: String(i.useip) === '0' ? i.dns || i.ip : i.ip || i.dns,
      port: i.port,
      available: AVAILABLE[i.available] ?? 'unknown',
      error: i.error || '',
    })),
    // active agent checks (6.4+): only when the host has them
    active: h.active_available != null && String(h.active_available) !== '0' ? AVAILABLE[h.active_available] : null,
  };
}

function problemOf(p) {
  return {
    id: String(p.eventid),
    name: p.name,
    severity: Number(p.severity) || 0,
    since: ms(p.clock),
    acknowledged: String(p.acknowledged) === '1',
    suppressed: String(p.suppressed) === '1',
    opdata: p.opdata || '',
    tags: (p.tags ?? []).map((t) => (t.value ? `${t.tag}:${t.value}` : t.tag)),
  };
}

const NUMERIC = new Set(['0', '3']);

function itemOf(i) {
  const numeric = NUMERIC.has(String(i.value_type));
  const out = {
    id: String(i.itemid),
    key: i.key_,
    name: i.name,
    type: Number(i.value_type),
    units: i.units || '',
    clock: ms(i.lastclock),
  };
  if (out.clock != null) {
    out.value = numeric ? Number(i.lastvalue) : String(i.lastvalue ?? '').slice(0, MAX_TEXT);
  }
  if (String(i.state) === '1') out.error = i.error || 'Not supported';
  const tags = (i.tags ?? []).map((t) => (t.value ? `${t.tag}:${t.value}` : t.tag));
  if (tags.length) out.tags = tags;
  const maps = (i.valuemap?.mappings ?? []).filter((m) => String(m.type ?? 0) === '0');
  if (maps.length) out.map = Object.fromEntries(maps.slice(0, 200).map((m) => [String(m.value), m.newvalue]));
  if (i.description) out.description = String(i.description).slice(0, 500);
  return out;
}

const HOST_OUTPUT = ['hostid', 'host', 'name', 'status', 'maintenance_status', 'active_available'];
const IF_OUTPUT = ['type', 'main', 'available', 'error', 'ip', 'dns', 'port', 'useip'];
const ITEM_OUTPUT = ['itemid', 'hostid', 'key_', 'name', 'value_type', 'units', 'lastvalue', 'lastclock', 'state', 'error', 'description'];

// ---- the hub ---------------------------------------------------------------------------

export class ZabbixHub {
  constructor({ request = httpRequest, delay = BATCH_MS } = {}) {
    this.request = request;
    this.delay = delay;
    this.servers = [];
    this.clients = new Map(); // server id -> ZabbixClient
    this.batches = new Map(); // server id -> pending batch
  }

  // From settings; clients are kept for servers whose connection didn't change.
  setServers(list) {
    this.servers = (list ?? []).map((s) => ({ ...s }));
    const keep = new Map();
    for (const s of this.servers) {
      const c = this.clients.get(s.id);
      keep.set(s.id, c && c.server.url === s.url && c.server.token === s.token && Boolean(c.server.ignoreTls) === Boolean(s.ignoreTls)
        ? Object.assign(c, { server: s })
        : new ZabbixClient(s, { request: this.request }));
    }
    this.clients = keep;
  }

  // A monitor's `server` is the server's id, or its name (a CSV written by hand).
  find(ref) {
    const r = String(ref ?? '').trim();
    if (!r) return this.servers.length === 1 ? this.servers[0] : null;
    return this.servers.find((s) => s.id === r) ?? this.servers.find((s) => s.name.toLowerCase() === r.toLowerCase()) ?? null;
  }

  client(ref) {
    const s = this.find(ref);
    if (!s) {
      throw new ZabbixError(this.servers.length
        ? `Unknown Zabbix server "${ref}" (Settings → Sources lists them)`
        : 'No Zabbix server is set up (Settings → Sources)');
    }
    return this.clients.get(s.id);
  }

  // A connection test: { version, hosts }.
  static async test(server, { request = httpRequest } = {}) {
    const c = new ZabbixClient(server, { request });
    const version = await c.ready({ timeoutMs: 10000 });
    const hosts = Number(await c.raw('host.get', { countOutput: true }, { timeoutMs: 10000 }));
    return { version, hosts };
  }

  // The server itself: the API answers and takes the token.
  async status(ref) {
    const c = this.client(ref);
    const start = performance.now();
    const version = await c.ready();
    const hosts = Number(await c.call('host.get', { countOutput: true, monitored_hosts: true }));
    return { version, hosts, ping: Math.round(performance.now() - start), name: c.server.name };
  }

  // Everything about one host: resolves { version, host, problems, items }
  // or null when Zabbix has no such host. `want` = { hostId?, host? }
  // (the id first; the technical name when there is no id or it's gone).
  host(ref, want) {
    const c = this.client(ref);
    const sid = c.server.id;
    let b = this.batches.get(sid);
    if (!b) {
      b = { waiting: [], timer: null };
      this.batches.set(sid, b);
      b.timer = setTimeout(() => {
        this.batches.delete(sid);
        this.#flush(c, b.waiting);
      }, this.delay);
    }
    return new Promise((resolve, reject) => b.waiting.push({ want, resolve, reject }));
  }

  async #flush(c, waiting) {
    try {
      const got = await this.#fetch(c, waiting.map((w) => w.want));
      for (const w of waiting) w.resolve(got(w.want));
    } catch (err) {
      for (const w of waiting) w.reject(err);
    }
  }

  // One round of API calls for many hosts; returns want -> snapshot | null.
  async #fetch(c, wants) {
    const version = await c.ready();
    const ids = [...new Set(wants.map((w) => w.hostId).filter(Boolean).map(String))];
    const params = { output: HOST_OUTPUT, selectInterfaces: IF_OUTPUT, [c.groupsParam]: ['name'], selectTags: ['tag', 'value'] };
    const hosts = new Map();
    if (ids.length) for (const h of await c.call('host.get', { ...params, hostids: ids })) hosts.set(String(h.hostid), h);
    // by technical name: no id given, or the id isn't there any more
    const names = [...new Set(wants.filter((w) => w.host && !hosts.has(String(w.hostId ?? ''))).map((w) => w.host))];
    const byName = new Map();
    if (names.length) {
      for (const h of await c.call('host.get', { ...params, filter: { host: names } })) {
        hosts.set(String(h.hostid), h);
        byName.set(h.host, String(h.hostid));
      }
    }
    const found = [...hosts.keys()];
    const problems = new Map(found.map((id) => [id, []]));
    const items = new Map(found.map((id) => [id, []]));
    if (found.length) {
      const list = await c.call('problem.get', {
        hostids: found, recent: false, output: ['eventid', 'objectid', 'name', 'severity', 'clock', 'acknowledged', 'suppressed', 'opdata'],
        selectTags: ['tag', 'value'], sortfield: ['eventid'], sortorder: 'DESC',
      });
      // a problem names its trigger, not its host
      const triggerIds = [...new Set(list.map((p) => String(p.objectid)))];
      const hostsOf = new Map();
      if (triggerIds.length) {
        const triggers = await c.call('trigger.get', { triggerids: triggerIds, output: ['triggerid'], selectHosts: ['hostid'], preservekeys: true });
        for (const [tid, t] of Object.entries(triggers)) hostsOf.set(String(tid), (t.hosts ?? []).map((x) => String(x.hostid)));
      }
      for (const p of list) for (const hid of hostsOf.get(String(p.objectid)) ?? []) problems.get(hid)?.push(problemOf(p));
      for (let i = 0; i < found.length; i += ITEM_CHUNK) {
        const chunk = found.slice(i, i + ITEM_CHUNK);
        const rows = await c.call('item.get', {
          hostids: chunk, output: ITEM_OUTPUT, selectTags: ['tag', 'value'], selectValueMap: ['mappings'],
          monitored: true, webitems: false, sortfield: 'name',
        });
        for (const r of rows) {
          const list2 = items.get(String(r.hostid));
          if (list2 && list2.length < MAX_ITEMS) list2.push(itemOf(r));
        }
      }
    }
    return (want) => {
      const id = want.hostId && hosts.has(String(want.hostId)) ? String(want.hostId) : byName.get(want.host);
      if (!id) return null;
      return { version, host: hostOf(hosts.get(id)), problems: problems.get(id), items: items.get(id) };
    };
  }

  // The hosts to pick from (Settings → Sources): every host with its groups
  // and whether Zabbix can reach it.
  async hosts(ref) {
    const c = this.client(ref);
    await c.ready();
    const groupParam = atLeast(c.version, '6.2') ? { with_hosts: true } : { real_hosts: true };
    const [groups, hosts] = await Promise.all([
      c.call('hostgroup.get', { output: ['groupid', 'name'], ...groupParam, sortfield: 'name' }),
      c.call('host.get', { output: HOST_OUTPUT, selectInterfaces: IF_OUTPUT, [c.groupsParam]: ['groupid'], sortfield: 'name' }),
    ]);
    return {
      version: c.version,
      groups: groups.map((g) => ({ id: String(g.groupid), name: g.name })),
      hosts: hosts.map((h) => {
        const x = hostOf({ ...h, hostgroups: [] });
        return {
          id: x.id,
          host: x.host,
          name: x.name,
          monitored: x.monitored,
          groupIds: (h.hostgroups ?? h.groups ?? []).map((g) => String(g.groupid)),
          available: availability(x),
          address: x.interfaces.find((i) => i.main)?.address ?? x.interfaces[0]?.address ?? '',
        };
      }),
    };
  }

  // An item's history (numeric items): [[ms, value]], or hourly trends
  // ({ trend: true }, [[ms, avg, min, max]]) for long spans.
  async history(ref, item, { from, to }) {
    const c = this.client(ref);
    const span = to - from;
    if (span > 3 * 86400000) {
      const rows = await c.call('trend.get', {
        itemids: [item.id], time_from: Math.floor(from / 1000), time_till: Math.ceil(to / 1000),
        output: ['clock', 'value_min', 'value_avg', 'value_max'], limit: 5000,
      });
      return { trend: true, points: rows.map((r) => [ms(r.clock), Number(r.value_avg), Number(r.value_min), Number(r.value_max)]).sort((a, b) => a[0] - b[0]) };
    }
    const rows = await c.call('history.get', {
      itemids: [item.id], history: item.type, time_from: Math.floor(from / 1000), time_till: Math.ceil(to / 1000),
      output: ['clock', 'value'], sortfield: 'clock', sortorder: 'DESC', limit: 5000,
    });
    return { trend: false, points: rows.map((r) => [ms(r.clock), Number(r.value)]).reverse() };
  }
}

// 'up' | 'down' | 'unknown': down only when something Zabbix polls is down
// and nothing answers.
export function availability(host) {
  const states = host.interfaces.filter((i) => i.main).map((i) => i.available);
  if (host.active) states.push(host.active);
  if (states.includes('up')) return 'up';
  return states.includes('down') ? 'down' : 'unknown';
}

export const newServerId = () => `z${crypto.randomBytes(4).toString('hex')}`;

// The module's hub (createApi sets it up from settings; checkers use it).
let hub = new ZabbixHub();
export const zabbixHub = () => hub;
export const setZabbixHub = (h) => { hub = h; };

// ---- the values everyone reads ------------------------------------------------------

// CPU, memory, disks, uptime and ping from the item keys Zabbix's own
// templates use (agent, Windows, SNMP), for the monitor's page, its card and
// problem definitions' cpu/memory/disk readings. Numbers, or null.
const CPU_MODES = new Set(['idle', 'user', 'system', 'nice', 'iowait', 'interrupt', 'softirq', 'steal', 'guest', 'guest_nice', 'irq', 'dpc', 'privileged']);
export function keyParams(key) {
  const m = /^[^[]+\[(.*)\]$/.exec(String(key));
  return m ? m[1].split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1')) : [];
}
const round1 = (v) => Math.round(v * 10) / 10;

export function standardValues(items = []) {
  const fresh = items.filter((i) => typeof i.value === 'number' && Number.isFinite(i.value) && !i.error);
  const byKey = new Map(fresh.map((i) => [i.key, i.value]));
  const first = (...keys) => keys.map((k) => byKey.get(k)).find((v) => v != null) ?? null;
  const prefixed = (prefix, keep = () => true) => fresh.filter((i) => i.key.startsWith(prefix) && keep(i));
  const avg = (list) => (list.length ? list.reduce((s, i) => s + i.value, 0) / list.length : null);
  const max = (list) => (list.length ? Math.max(...list.map((i) => i.value)) : null);

  let cpu = first('system.cpu.util');
  if (cpu == null) cpu = avg(prefixed('system.cpu.util[', (i) => !keyParams(i.key).some((p) => CPU_MODES.has(p))));
  let memory = first('vm.memory.utilization', 'vm.memory.util', 'vm.memory.size[pused]');
  if (memory == null) memory = max(prefixed('vm.memory.util['));
  const disks = [];
  for (const i of fresh) {
    const m = /^vfs\.fs\.(?:dependent\.)?size\[(.+),pused\]$/.exec(i.key);
    if (m) disks.push({ name: keyParams(i.key)[0] || m[1], value: round1(i.value) });
    else if (i.key.startsWith('vfs.fs.pused[')) disks.push({ name: i.name.replace(/^(FS|Storage)\s*\[?([^\]]*)\]?.*$/i, '$2') || i.name, value: round1(i.value) });
  }
  let uptime = first('system.uptime', 'system.hw.uptime', 'system.net.uptime');
  if (uptime == null) uptime = max([...prefixed('system.hw.uptime['), ...prefixed('system.net.uptime[')]);
  // icmppingsec is 0 while the ping fails
  const pingSec = first('icmpping') === 0 ? null : first('icmppingsec');
  return {
    cpu: cpu == null ? null : round1(cpu),
    memory: memory == null ? null : round1(memory),
    disks: disks.sort((a, b) => b.value - a.value),
    uptime,
    ping: pingSec == null ? null : Math.round(pingSec * 1000 * 10) / 10,
    reachable: first('icmpping'),
  };
}
