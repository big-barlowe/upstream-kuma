// What a problem definition can read, per monitor: the reading sources
// (FIELDS), which monitors each fits (canRead), the tests that suit each
// kind of value, and how a reading reads in words. The engine
// (src/problems.js reads the values) and the pages both use it, so what the
// form offers is what the engine does. No imports. A monitor works with the
// server's monitors (with `config`) and with /api/state's (with `target`,
// `sourceServer` instead).

// Every monitor type (the filter's `type:` keys in a scope).
export const TYPES = ['http', 'tcp', 'ping', 'dns', 'ha_entity', 'minecraft', 'snmp', 'zabbix', 'push', 'group'];
// The types with a check of their own (a response time and a message).
const CHECKED = TYPES.filter((t) => t !== 'group');
// the machines with CPU, memory and disks: a Home Assistant instance's too
const DEVICES = ['snmp', 'zabbix', 'ha_entity'];

// kind: 'number' | 'percent' | 'days' (numbers with a unit), 'text', or
// 'any' (a number or text, whichever it reads: OIDs, items, entity states).
// param: the field naming what to read ('oid', 'key', 'name'), with
// `fields` for an interface's.
export const FIELDS = {
  response: { label: 'Response time', types: CHECKED, kind: 'number', units: 'ms' },
  message: { label: 'Check message', types: CHECKED, kind: 'text' },
  status: { label: 'HTTP status code', types: ['http'], kind: 'number' },
  size: { label: 'Response size', types: ['http'], kind: 'number', units: 'bytes' },
  cert: { label: 'Certificate expiry', types: ['http'], kind: 'days' },
  domain: { label: 'Domain expiry', types: ['http'], kind: 'days' },
  records: { label: 'DNS answer', types: ['dns'], kind: 'text' },
  state: { label: 'Entity state', types: ['ha_entity'], kind: 'any' },
  attribute: { label: 'Entity attribute', types: ['ha_entity'], kind: 'any', param: 'key', placeholder: 'battery_level' },
  fact: { label: 'Home Assistant fact', types: ['ha_entity'], kind: 'any', param: 'key', placeholder: 'Core update' },
  sensor: { label: 'System Monitor sensor', types: ['ha_entity'], kind: 'any', param: 'key', placeholder: 'sensor.system_monitor_swap_usage' },
  players: { label: 'Players online', types: ['minecraft'], kind: 'number' },
  version: { label: 'Server version', types: ['minecraft'], kind: 'text' },
  oid: { label: 'SNMP value (OID)', types: ['snmp'], kind: 'any', param: 'oid', placeholder: '1.3.6.1.2.1.33.1.4.1.0' },
  item: { label: 'Zabbix item (key)', types: ['zabbix'], kind: 'any', param: 'key', placeholder: 'system.cpu.load[all,avg1]' },
  cpu: { label: 'CPU load', types: DEVICES, kind: 'percent' },
  memory: { label: 'Memory use', types: DEVICES, kind: 'percent' },
  disk: { label: 'Fullest disk', types: DEVICES, kind: 'percent' },
  resource: { label: 'Disk or storage, by name', types: DEVICES, kind: 'percent', param: 'name', placeholder: '/var' },
  uptime: { label: 'Uptime', types: DEVICES, kind: 'number', units: 'hours' },
  interface: {
    label: 'Interface',
    types: ['snmp'],
    param: 'name',
    placeholder: 'eth0',
    fields: {
      status: { label: 'status', kind: 'text' },
      in: { label: 'traffic in', kind: 'number', units: 'Mbit/s' },
      out: { label: 'traffic out', kind: 'number', units: 'Mbit/s' },
      util: { label: 'utilization', kind: 'percent' },
    },
  },
};
export const SOURCES = Object.keys(FIELDS);

// The kind and units of one reading (an interface's depend on its field).
export function kindOf(r) {
  const f = FIELDS[r?.source];
  if (!f) return { kind: 'any', units: '' };
  const x = f.fields ? f.fields[r.field] ?? Object.values(f.fields)[0] : f;
  return { kind: x.kind, units: x.kind === 'percent' ? '%' : x.kind === 'days' ? 'days' : x.units ?? '' };
}

// The tests, and which suit a kind.
export const OP_LABEL = {
  '>=': 'is at least',
  '>': 'is above',
  '<=': 'is at most',
  '<': 'is below',
  in: 'is one of',
  'not-in': 'is none of',
  contains: 'contains',
  'not-contains': 'doesn’t contain',
};
export const OPS = Object.keys(OP_LABEL);
export const LIST_OPS = new Set(['in', 'not-in', 'contains', 'not-contains']);
export function opsFor(kind) {
  if (kind === 'text') return ['in', 'not-in', 'contains', 'not-contains'];
  if (kind === 'any') return OPS;
  return ['>=', '>', '<=', '<', 'in', 'not-in'];
}

// Names that are never registered domains: private suffixes (RFC 6762,
// 6761, 8375, ICANN's .internal) and ones people use at home or at work.
const PRIVATE = ['local', 'lan', 'home', 'internal', 'localhost', 'localdomain', 'test', 'example', 'invalid', 'intranet', 'corp', 'private', 'home.arpa', 'arpa'];

export const urlOf = (m) => String(m?.config?.url ?? m?.target ?? '');

// "https://Shop.Example.com:8443/x" -> "shop.example.com"; '' if no URL.
export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  } catch {
    return '';
  }
}

// Whether a host name could be a registered domain (so it has an expiry to
// look up): not an address, not one label, not a private suffix.
export function isDomainName(host) {
  if (!host || !host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host)) return false;
  return !PRIVATE.some((s) => host === s || host.endsWith(`.${s}`));
}

// A source's own monitor (the Zabbix server, a Home Assistant instance)
// has no host items or entity to read.
const sourceItself = (m, kind) => m.sourceServer === kind
  || (m.config != null && (kind === 'zabbix' ? !m.config.hostId && !m.config.host : !m.config.entityId));

// Whether a reading of `source` can be read from monitor `m`.
export function canRead(source, m) {
  if (!m || !FIELDS[source]?.types.includes(m.type)) return false;
  if (m.type === 'zabbix' && source !== 'response' && source !== 'message') return !sourceItself(m, 'zabbix');
  // an entity has a state and attributes; the instance itself, the machine
  if (m.type === 'ha_entity' && source !== 'response' && source !== 'message') {
    return (source === 'state' || source === 'attribute') !== sourceItself(m, 'homeassistant');
  }
  if (source === 'cert') return /^https:/i.test(urlOf(m));
  if (source === 'domain') return isDomainName(hostOf(urlOf(m)));
  return true;
}

// Whether any of a definition's readings fits `m` (it watches only those).
export const readsFrom = (readings, m) => (readings ?? []).some((r) => canRead(r.source, m));

// Whether there's anything at all to read on `m`.
export const readable = (m) => SOURCES.some((s) => canRead(s, m));

// Two readings read the same thing (whatever their tests).
export const sameReading = (a, b) => a.source === b.source && (a.oid ?? '') === (b.oid ?? '') && (a.key ?? '') === (b.key ?? '')
  && (a.name ?? '') === (b.name ?? '') && (a.field ?? '') === (b.field ?? '');

// "Interface eth0 traffic in", "Disk /var", "Entity attribute battery_level".
export function readingName(r) {
  const f = FIELDS[r.source];
  if (!f) return r.source;
  if (r.source === 'interface') return `Interface ${r.name} ${f.fields[r.field]?.label ?? r.field}`;
  if (r.source === 'resource') return /^(cpu|memory|disk\b.*)$/i.test(r.name) ? r.name : `Disk ${r.name}`;
  if (r.source === 'attribute') return `Attribute ${r.key}`;
  if (r.source === 'fact') return r.key;
  if (r.source === 'sensor') return r.key;
  if (r.source === 'oid') return r.oid;
  if (r.source === 'item') return r.key;
  return f.label;
}
