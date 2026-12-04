// Problems besides "a monitor is down": kind 'value' watches a value on
// certain monitors and is open while a test on it holds.
//
// A value problem's config:
//   monitorIds              these monitors, plus
//   tagIds, tagMatch, tagExpr  the ones the tag filter picks (pills, or an
//              expression that may also say `type:http`, like Flows'
//              filter); neither = every monitor its readings fit
//   readings   [{ source, oid?, key?, name?, field?, op, values?, value?,
//              label?, names?, where? }]: ways to read the value. Devices
//              differ (a standard MIB, or each vendor's own), so a monitor
//              uses the first reading it answers.
//                source  a key of FIELDS (public/js/readings.js): what is read
//                        (an OID, a Zabbix item by `key`, CPU, a disk by
//                        `name`, an interface's `field`, response time, the
//                        check's message, a certificate's days left…), and
//                        which monitors it fits (canRead())
//                op      '<' '<=' '>' '>=' (value), 'in' | 'not-in' (values,
//                        exact, any case) or 'contains' | 'not-contains'
//                        (values, as text)
//                names   { "5": "battery" }, for values no loaded MIB names
//                where   { sysObjectId?, monitorIds? }: only devices of that
//                        model (sysObjectID, exact) or only those monitors
//   checks     how many checks in a row before it opens (default 1)
//   recovery   send a resolved alert when it clears (default true)
//   downstream list everything below the monitor in its alert (default false)

import { HttpError } from './validate.js';
import { isOid } from './snmp.js';
import { standardValues } from './zabbix.js';
import { parseTagExpr } from '../public/js/filter.js';
import { ruleTagTest, SEVERITIES } from '../public/js/rules.js';
import { SOURCES, FIELDS, TYPES, OPS, LIST_OPS, OP_LABEL, canRead, readsFrom, readable, kindOf, opsFor, readingName } from '../public/js/readings.js';

export { SEVERITIES, SOURCES, OPS, readable };
const DAY = 86400000;
const MAX_READINGS = 20;
const MAX_MONITORS = 500;

// ---- which monitors ------------------------------------------------------------

// A test of whether a monitor is in a problem's scope: (m, tagIdsOfMonitor)
// -> boolean. Listed monitors, plus what the tag filter picks; neither =
// all. Deleted tags, a broken expression or deleted monitors match nothing
// rather than widening to all.
export function scopeTester(problem, tags) {
  const c = problem.config;
  const ids = new Set(c.monitorIds ?? []);
  const tagged = Boolean(c.tagExpr || c.tagIds?.length);
  if (!ids.size && !tagged) return () => true;
  const t = tagged ? ruleTagTest(c, tags, { types: TYPES }) : null;
  return (m, tagIds) => ids.has(m.id) || (tagged && !t.error && t.test(tagIds, m.type));
}

export const inScope = (problem, m, tagIdsOfMonitor, tags) => scopeTester(problem, tags)(m, tagIdsOfMonitor);

// Whether a problem watches `m`: in its scope, and one of its readings fits.
export const watches = (problem, m, tagIdsOfMonitor, tags) => readsFrom(problem.config.readings, m) && inScope(problem, m, tagIdsOfMonitor, tags);

// The same for many monitors: a function of (m, tagIds) per problem.
export function watcher(problem, tags) {
  const scope = scopeTester(problem, tags);
  return (m, tagIds) => readsFrom(problem.config.readings, m) && scope(m, tagIds);
}

// The OIDs a set of problems needs read on one monitor.
export function probeOids(problems) {
  const oids = new Set();
  for (const p of problems) for (const r of p.config.readings ?? []) if (r.source === 'oid') oids.add(r.oid);
  return [...oids];
}

// ---- reading values --------------------------------------------------------------

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const pct = (s) => (s.size ? Math.round((s.used / s.size) * 100) : null);
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const num = (value, text) => (value == null || !Number.isFinite(Number(value)) ? null : { value: Number(value), text });

// The value one reading gets out of a check, or null: { value, text }.
// result: { ping, msg, probe: { [oid]: { value, text } }, data (the
// check's snapshot) }. `value` may be a list (a DNS answer's records).
export function readValue(reading, { probe = {}, data = null, ping = null, msg = null } = {}, now = Date.now()) {
  const r = reading;
  switch (r.source) {
    case 'oid': {
      const got = probe?.[r.oid];
      if (!got || got.value == null) return null;
      const named = r.names?.[String(got.value)];
      return { value: got.value, text: named ? `${named} (${got.value})` : got.text ?? String(got.value) };
    }
    case 'response': return num(ping, `${ping < 10 ? Math.round(ping * 10) / 10 : Math.round(ping)} ms`);
    case 'message': return msg == null || msg === '' ? null : { value: String(msg), text: String(msg) };
    default:
  }
  if (!data) return null;
  switch (r.source) {
    case 'cert': return expiryValue(data.tls?.validTo, now, 'Certificate');
    case 'domain': return data.domain?.error ? null : expiryValue(data.domain?.expires, now, data.domain?.name ?? 'Domain');
    case 'status': return num(data.http?.code, `HTTP ${data.http?.code}`);
    case 'size': return num(data.http?.size, `${data.http?.size} bytes`);
    case 'records': return Array.isArray(data.records) ? { value: data.records, text: data.records.join(', ') || 'nothing' } : null;
    case 'state': return data.state == null ? null : { value: data.state, text: `${data.state}${data.unit ? ` ${data.unit}` : ''}` };
    case 'attribute': {
      const attrs = data.attributes ?? {};
      const k = r.key in attrs ? r.key : Object.keys(attrs).find((x) => sameName(x, r.key));
      if (k == null || attrs[k] == null) return null;
      return { value: attrs[k], text: `${k}: ${attrs[k]}` };
    }
    case 'fact': {
      const facts = data.homeassistant?.facts ?? {};
      const k = r.key in facts ? r.key : Object.keys(facts).find((x) => sameName(x, r.key));
      return k == null ? null : { value: facts[k], text: `${k}: ${facts[k]}` };
    }
    case 'sensor': {
      const x = (data.sensors ?? []).find((y) => y.id === r.key) ?? (data.sensors ?? []).find((y) => sameName(y.key, r.key) || sameName(y.name, r.key));
      if (!x || x.value == null) return null;
      return { value: x.value, text: `${x.name}: ${x.value}${x.unit ? ` ${x.unit}` : ''}` };
    }
    case 'players': return num(data.players?.online, `${data.players?.online}/${data.players?.max} players`);
    case 'version': return data.version ? { value: data.version, text: data.version } : null;
    default:
  }
  if (data.items) return zabbixValue(r, data.items);
  if (data.homeassistant) return summaryValue(r, data.summary ?? {});
  switch (r.source) {
    case 'cpu': return data.cpu?.load == null ? null : { value: data.cpu.load, text: `CPU ${data.cpu.load}%` };
    case 'memory': {
      const mem = data.storage?.find((s) => s.kind === 'memory');
      const v = mem && pct(mem);
      return v == null ? null : { value: v, text: `Memory ${v}%` };
    }
    case 'disk': {
      const disks = (data.storage ?? []).filter((s) => s.kind === 'disk' && s.size).map((s) => ({ name: s.name, v: pct(s) }));
      if (!disks.length) return null;
      const worst = disks.reduce((a, b) => (b.v > a.v ? b : a));
      return { value: worst.v, text: `${worst.name} ${worst.v}% full` };
    }
    case 'resource': {
      const s = (data.storage ?? []).find((x) => sameName(x.name, r.name) && x.size);
      return s ? { value: pct(s), text: `${s.name} ${pct(s)}% used` } : null;
    }
    case 'uptime': return data.system?.uptime == null ? null : num(round(data.system.uptime / 3600), upText(data.system.uptime));
    case 'interface': return interfaceValue(r, data.interfaces ?? []);
    default: return null;
  }
}

// "up 5.2 hours", "up 51 days (1229 hours)": the value is in hours.
const upText = (s) => (s < 48 * 3600 ? `up ${round(s / 3600)} hours` : `up ${Math.floor(s / 86400)} days (${Math.round(s / 3600)} hours)`);

function interfaceValue(r, interfaces) {
  const i = interfaces.find((x) => sameName(x.name, r.name)) ?? interfaces.find((x) => x.alias && sameName(x.alias, r.name));
  if (!i) return null;
  const mbit = (bps) => (bps == null ? null : round(bps / 1e6, 2));
  switch (r.field) {
    case 'status': return { value: i.oper, text: `${i.name} ${i.oper}` };
    case 'in': return num(mbit(i.inBps), `${i.name} ↓ ${mbit(i.inBps)} Mbit/s`);
    case 'out': return num(mbit(i.outBps), `${i.name} ↑ ${mbit(i.outBps)} Mbit/s`);
    case 'util': {
      if (!i.speed || (i.inBps == null && i.outBps == null)) return null;
      const v = round((Math.max(i.inBps ?? 0, i.outBps ?? 0) / i.speed) * 100);
      return { value: v, text: `${i.name} ${v}% used` };
    }
    default: return null;
  }
}

// Days left until `at` (whole days, negative once past): "Certificate: 41
// days left (2027-01-03)", "example.com: expired 2 days ago (…)".
export function expiryValue(at, now, what) {
  if (!Number.isFinite(at)) return null;
  const days = Math.floor((at - now) / DAY);
  const date = new Date(at).toISOString().slice(0, 10);
  const left = days >= 0 ? `${days} day${days === 1 ? '' : 's'} left` : `expired ${-days} day${days === -1 ? '' : 's'} ago`;
  return { value: days, text: `${what}: ${left} (${date})` };
}

// A number with a Zabbix item's units, as its page shows it: "22%",
// "1.09", "6.2 GiB", "182 Mbps", "41d 7h", "0.4 ms", "4.12 ksps".
const short = (n) => (Number.isInteger(n) ? String(n) : Math.abs(n) >= 0.01 ? String(Number(n.toFixed(2))) : String(Number(n.toPrecision(2))));
const scaled = (v, step, names) => {
  let i = 0;
  while (Math.abs(v) >= step && i < names.length - 1) {
    v /= step;
    i++;
  }
  return `${short(i ? Number(v.toFixed(1)) : v)} ${names[i]}`;
};
export function itemNumber(v, units = '', key = '') {
  const u = units ?? '';
  if (u === '%') return `${short(v)}%`;
  if (u === 'B') return scaled(v, 1024, ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']);
  if (u === 'Bps') return `${scaled(v, 1024, ['B', 'KiB', 'MiB', 'GiB', 'TiB'])}/s`;
  if (u === 'bps') return scaled(v, 1000, ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps']);
  if (u === 'uptime' || (u === 's' && /uptime/i.test(key))) return `${Math.floor(v / 86400)}d ${Math.floor((v % 86400) / 3600)}h`;
  if (u === 'unixtime') return v ? new Date(v * 1000).toISOString().replace('T', ' ').slice(0, 16) : '—';
  if (u === 's') return Math.abs(v) < 1 && v ? `${short(v * 1000)} ms` : `${short(v)} s`;
  const unit = u.replace(/^!/, '');
  if (unit && !u.startsWith('!') && Math.abs(v) >= 1000) return `${scaled(v, 1000, ['', 'k', 'M', 'G', 'T'])}${unit}`;
  return unit ? `${short(v)} ${unit}` : short(v);
}

// The same from a Zabbix host's items.
function zabbixValue(reading, items) {
  if (reading.source === 'item') {
    const it = items.find((i) => i.key === reading.key);
    if (!it || it.value == null || it.error) return null;
    const named = reading.names?.[String(it.value)] ?? it.map?.[String(it.value)];
    const text = named ? `${named} (${it.value})` : typeof it.value === 'number' ? itemNumber(it.value, it.units, it.key) : String(it.value);
    return { value: it.value, text };
  }
  return summaryValue(reading, standardValues(items));
}

// The same from a summary { cpu, memory, disks (fullest first), uptime }:
// Zabbix's standard values, a Home Assistant instance's machine.
function summaryValue(reading, std) {
  switch (reading.source) {
    case 'cpu': return std.cpu == null ? null : { value: std.cpu, text: `CPU ${std.cpu}%` };
    case 'memory': return std.memory == null ? null : { value: std.memory, text: `Memory ${std.memory}%` };
    case 'disk': {
      const worst = [...(std.disks ?? [])].sort((a, b) => b.value - a.value)[0];
      return worst ? { value: worst.value, text: `${worst.name} ${worst.value}% full` } : null;
    }
    case 'resource': {
      const d = (std.disks ?? []).find((x) => sameName(x.name, reading.name));
      return d ? { value: d.value, text: `${d.name} ${d.value}% used` } : null;
    }
    case 'uptime': return std.uptime == null ? null : num(round(std.uptime / 3600), upText(std.uptime));
    default: return null;
  }
}

const isNum = (v) => typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(String(v).trim());
const same = (a, b) => (isNum(a) && isNum(b) ? Number(a) === Number(b) : String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
const has = (a, b) => String(a).toLowerCase().includes(String(b).toLowerCase());

// Whether a value holds the test. A list (DNS records) is one of the
// values if any record is, and contains a text if any record does.
export function testReading(reading, value) {
  const list = Array.isArray(value) ? value : [value];
  const n = Number(value);
  const numeric = !Array.isArray(value) && value !== '' && value != null && Number.isFinite(n) && typeof value !== 'boolean';
  switch (reading.op) {
    case 'in': return list.some((x) => reading.values.some((v) => same(x, v)));
    case 'not-in': return !list.some((x) => reading.values.some((v) => same(x, v)));
    case 'contains': return list.some((x) => reading.values.some((v) => has(x, v)));
    case 'not-contains': return !list.some((x) => reading.values.some((v) => has(x, v)));
    case '<': return numeric && n < reading.value;
    case '<=': return numeric && n <= reading.value;
    case '>': return numeric && n > reading.value;
    case '>=': return numeric && n >= reading.value;
    default: return false;
  }
}

// Whether a reading is meant for this monitor at all.
export function readingApplies(reading, monitor, result) {
  if (monitor && !canRead(reading.source, monitor)) return false;
  const w = reading.where;
  if (!w) return true;
  if (w.monitorIds?.length && !w.monitorIds.includes(monitor?.id)) return false;
  if (w.sysObjectId && String(result?.data?.system?.objectId ?? '').replace(/^\./, '') !== w.sysObjectId) return false;
  return true;
}

// { state: 'open' | 'ok' | 'unknown', value?, reading? } for one check. A
// number test on text (a state of "unavailable") doesn't count as an answer.
export function evaluate(problem, result, monitor = null, now = Date.now()) {
  const readings = problem.config.readings ?? [];
  for (let i = 0; i < readings.length; i++) {
    if (!readingApplies(readings[i], monitor, result)) continue;
    const got = readValue(readings[i], result, now);
    if (!got) continue;
    if (!LIST_OPS.has(readings[i].op) && (Array.isArray(got.value) || !isNum(got.value))) continue;
    return { state: testReading(readings[i], got.value) ? 'open' : 'ok', value: got.text, reading: i };
  }
  return { state: 'unknown', value: '' };
}

// ---- what a monitor has to read ---------------------------------------------------

// Every reading monitor `m` answers now, for its page: [{ reading: {
// source, oid?, key?, name?, field? }, name, group?, value, text, kind,
// units }]. last: { ping, msg } from its last check; snap: its snapshot.
export function availableReadings(m, snap, last = {}, now = Date.now()) {
  const data = snap ?? null;
  const out = [];
  const add = (reading, group = null, got = readValue(reading, { data, ping: last.ping, msg: last.msg }, now)) => {
    if (!got || !canRead(reading.source, m)) return;
    out.push({ reading, name: readingName(reading), group, value: got.value, text: got.text, ...kindOf(reading) });
  };
  add({ source: 'response' });
  add({ source: 'message' });
  if (!data) return out;
  switch (m.type) {
    case 'http': ['status', 'size', 'cert', 'domain'].forEach((source) => add({ source })); break;
    case 'dns': add({ source: 'records' }); break;
    case 'ha_entity':
      if (data.homeassistant) {
        // the instance itself: the machine it runs on, and what it says about itself
        ['cpu', 'memory'].forEach((source) => add({ source }));
        for (const d of data.summary?.disks ?? []) add({ source: 'resource', name: d.name });
        add({ source: 'uptime' });
        // the System Monitor's other sensors (the four above are CPU, memory, disks, uptime)
        for (const x of data.sensors ?? []) {
          if (/^(processor_use|memory_usage|disk_usage(_.*)?|last_boot|uptime)$/.test(x.key)) continue;
          add({ source: 'sensor', key: x.id, label: x.name }, 'System Monitor');
        }
        for (const key of Object.keys(data.homeassistant.facts ?? {})) add({ source: 'fact', key }, 'Home Assistant');
        break;
      }
      add({ source: 'state' });
      for (const key of Object.keys(data.attributes ?? {})) add({ source: 'attribute', key }, 'Attributes');
      break;
    case 'minecraft': add({ source: 'players' }); add({ source: 'version' }); break;
    case 'snmp': {
      add({ source: 'cpu' });
      add({ source: 'memory' });
      for (const s of data.storage ?? []) if (s.kind === 'disk' && s.size) add({ source: 'resource', name: s.name });
      add({ source: 'uptime' });
      for (const c of data.custom ?? []) {
        if (c.value == null) continue;
        add({ source: 'oid', oid: c.oid, label: c.label }, 'Values', { value: c.value, text: c.text ?? String(c.value) });
      }
      const ifs = (data.interfaces ?? []).filter((i) => i.admin === 'up' && i.kind !== 'Loopback');
      for (const i of ifs) for (const field of Object.keys(FIELDS.interface.fields)) add({ source: 'interface', name: i.name, field }, 'Interfaces');
      break;
    }
    case 'zabbix': {
      ['cpu', 'memory'].forEach((source) => add({ source }));
      for (const d of standardValues(data.items ?? []).disks) add({ source: 'resource', name: d.name });
      add({ source: 'uptime' });
      const pinned = new Set(m.config?.items ?? []);
      for (const it of data.items ?? []) if (pinned.has(it.key)) add({ source: 'item', key: it.key, label: it.name }, 'Values');
      break;
    }
    default:
  }
  return out;
}

// ---- validation ------------------------------------------------------------------

const idList = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null);
const text = (v, max) => String(v ?? '').trim().slice(0, max);

function normalizeReading(r, i) {
  const where = `Reading ${i + 1}`;
  if (!SOURCES.includes(r?.source)) throw new HttpError(400, `${where}: pick what to read`);
  const source = r.source;
  const f = FIELDS[source];
  const out = { source };
  if (source === 'oid') {
    const oid = text(r.oid, 400).replace(/^\./, '');
    if (!isOid(oid)) throw new HttpError(400, `${where}: "${oid}" is not an OID`);
    out.oid = oid;
  } else if (f.param === 'key') {
    const key = text(r.key, 500);
    if (!key) throw new HttpError(400, `${where}: give the ${source === 'item' ? 'Zabbix item key' : 'attribute'}`);
    out.key = key;
  } else if (f.param === 'name') {
    const name = text(r.name, 200);
    if (!name) throw new HttpError(400, `${where}: give the ${source === 'interface' ? 'interface' : 'disk'}’s name`);
    out.name = name;
  }
  if (f.fields) {
    if (!f.fields[r.field]) throw new HttpError(400, `${where}: pick what to read of the interface`);
    out.field = r.field;
  }
  const { kind } = kindOf(out);
  const op = OPS.includes(r.op) ? r.op : null;
  if (!op) throw new HttpError(400, `${where}: pick a test`);
  if (!opsFor(kind).includes(op)) throw new HttpError(400, `${where}: “${OP_LABEL[op]}” doesn’t suit ${readingName(out)}`);
  out.op = op;
  if (LIST_OPS.has(op)) {
    const values = (Array.isArray(r.values) ? r.values : String(r.values ?? '').split(','))
      .map((v) => (typeof v === 'number' ? v : text(v, 200))).filter((v) => v !== '');
    if (!values.length) throw new HttpError(400, `${where}: give at least one value`);
    out.values = values.map((v) => (op.endsWith('contains') ? String(v) : /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v) : v)).slice(0, 50);
  } else {
    const value = Number(r.value);
    if (r.value === '' || r.value == null || !Number.isFinite(value)) throw new HttpError(400, `${where}: give a number to compare with`);
    out.value = value;
  }
  const label = text(r.label, 60);
  if (label) out.label = label;
  if (r.where && typeof r.where === 'object') {
    const scope = {};
    const sys = text(r.where.sysObjectId, 400).replace(/^\./, '');
    if (sys) {
      if (!isOid(sys)) throw new HttpError(400, `${where}: "${sys}" is not a sysObjectID`);
      scope.sysObjectId = sys;
    }
    const ids = idList(r.where.monitorIds);
    if (ids?.length) scope.monitorIds = [...new Set(ids)].slice(0, MAX_MONITORS);
    if (Object.keys(scope).length) out.where = scope;
  }
  if (r.names && typeof r.names === 'object') {
    const names = Object.fromEntries(Object.entries(r.names).slice(0, 100).map(([k, v]) => [text(k, 40), text(v, 60)]).filter(([k, v]) => k && v));
    if (Object.keys(names).length) out.names = names;
  }
  return out;
}

// A value problem from a request body, over `base` (the stored one) for
// anything left out. Throws HttpError on anything invalid.
export function normalizeValueProblem(body, base = { name: '', severity: 'warning', config: {} }, tags = []) {
  const name = text(body.name ?? base.name, 80);
  if (!name) throw new HttpError(400, 'Name is required');
  const severity = body.severity ?? base.severity;
  if (!SEVERITIES[severity]) throw new HttpError(400, `Severity must be one of ${Object.keys(SEVERITIES).join(', ')}`);
  const c = { ...base.config, ...(body.config ?? {}) };
  let tagExpr = text(c.tagExpr, 1000);
  if (tagExpr) {
    const expr = parseTagExpr(tagExpr, tags, { types: TYPES });
    if (expr?.error) throw new HttpError(400, expr.error);
    tagExpr += ')'.repeat(expr?.unclosed ?? 0);
  }
  const readings = Array.isArray(c.readings) ? c.readings : [];
  if (!readings.length) throw new HttpError(400, 'Add at least one reading');
  if (readings.length > MAX_READINGS) throw new HttpError(400, `At most ${MAX_READINGS} readings`);
  const checks = Math.round(Number(c.checks ?? 1));
  return {
    name,
    severity,
    config: {
      monitorIds: [...new Set(idList(c.monitorIds) ?? [])].slice(0, MAX_MONITORS),
      tagIds: tagExpr ? [] : (idList(c.tagIds) ?? []),
      tagMatch: c.tagMatch === 'all' ? 'all' : 'any',
      tagExpr,
      readings: readings.map(normalizeReading),
      checks: Number.isFinite(checks) ? Math.min(20, Math.max(1, checks)) : 1,
      recovery: c.recovery !== false,
      downstream: c.downstream === true,
    },
  };
}
