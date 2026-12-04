// Problems: Settings → Problem definitions (the built-in "Monitor down" and
// value problems, with ready-made ones to start from), and the Unresolved
// table on the Alerts page. How a value problem is
// evaluated lives in src/problems.js.

import { api, h, fill, toast, modal, confirmDialog, fmtAgo, fmtTime, storage, store, TYPE_LABEL } from './util.js';
import { tagPill, matchToggle, matchIcon, tagExprEditor, TAG_MATCH } from './tags.js';
import { parseTagExpr, exprName } from './filter.js';
import { ruleTagTest, SEVERITIES } from './rules.js';
import { iconEl } from './icons.js';
import { readsFrom, FIELDS, OP_LABEL, LIST_OPS, opsFor, kindOf, readingName, sameReading, TYPES } from './readings.js';

export { SEVERITIES };
const SEV_KEYS = Object.keys(SEVERITIES);

export const sevBadge = (sev) => h('span', { class: `sev-badge sev-${sev}` }, SEVERITIES[sev]?.label ?? sev);

// The highest severity among a monitor's open value problems, for Flows
// and the list. Only while it's up: otherwise the value is stale, and its
// status already says more.
export function monitorSeverity(m, open) {
  if (m.status !== 'up') return null;
  let best = null;
  for (const x of open) {
    if (x.monitorId !== m.id) continue;
    if (!best || SEVERITIES[x.severity].rank > SEVERITIES[best].rank) best = x.severity;
  }
  return best;
}

// ---- ready-made problems ------------------------------------------------------

const OUTPUT_SOURCE = { 1: 'other', 2: 'none', 3: 'normal', 4: 'bypass', 5: 'battery', 6: 'booster', 7: 'reducer' };
const APC_OUTPUT = { 1: 'unknown', 2: 'onLine', 3: 'onBattery', 4: 'onSmartBoost', 5: 'timedSleeping', 6: 'softwareBypass', 7: 'off', 8: 'rebooting', 9: 'switchedBypass', 10: 'hardwareFailureBypass', 11: 'sleepingUntilPowerReturn', 12: 'onSmartTrim' };
const CP_OUTPUT = { 1: 'unknown', 2: 'onLine', 3: 'onBattery', 4: 'onBoost', 5: 'sleeping', 6: 'onBypass', 7: 'rebooting', 8: 'standBy', 9: 'onBuck' };
const oid = (label, o, values, names) => ({ source: 'oid', label, oid: o, op: 'in', values, names });

// Readings for the same thing on different makes: a device uses the first
// one it answers. The standard UPS-MIB (RFC 1628) covers most UPSes with a
// network card; the vendor ones catch cards that only speak their own MIB.
export const PRESETS = [
  {
    key: 'ups-battery',
    name: 'UPS on battery',
    severity: 'warning',
    tag: 'UPS',
    about: 'Mains power is out and the UPS is running on its battery.',
    config: {
      downstream: true,
      readings: [
        oid('UPS-MIB (standard)', '1.3.6.1.2.1.33.1.4.1.0', [5], OUTPUT_SOURCE),
        oid('APC', '1.3.6.1.4.1.318.1.1.1.4.1.1.0', [3], APC_OUTPUT),
        oid('Eaton', '1.3.6.1.4.1.534.1.4.5.0', [5], OUTPUT_SOURCE),
        oid('CyberPower', '1.3.6.1.4.1.3808.1.1.1.4.1.1.0', [3], CP_OUTPUT),
      ],
    },
  },
  {
    key: 'ups-low',
    name: 'UPS battery low',
    severity: 'severe',
    tag: 'UPS',
    about: 'The battery is low or depleted: what it powers is about to go down.',
    config: {
      downstream: true,
      readings: [
        oid('UPS-MIB (standard)', '1.3.6.1.2.1.33.1.2.1.0', [3, 4], { 1: 'unknown', 2: 'batteryNormal', 3: 'batteryLow', 4: 'batteryDepleted' }),
        oid('APC', '1.3.6.1.4.1.318.1.1.1.2.1.1.0', [3], { 1: 'unknown', 2: 'batteryNormal', 3: 'batteryLow', 4: 'batteryInFaultCondition' }),
        oid('CyberPower', '1.3.6.1.4.1.3808.1.1.1.2.1.1.0', [3], { 1: 'unknown', 2: 'batteryNormal', 3: 'batteryLow', 4: 'batteryNotPresent' }),
      ],
    },
  },
  {
    key: 'ups-bypass',
    name: 'UPS on bypass',
    severity: 'warning',
    tag: 'UPS',
    about: 'Power goes straight through, so the UPS would not cover an outage.',
    config: {
      readings: [
        oid('UPS-MIB (standard)', '1.3.6.1.2.1.33.1.4.1.0', [4], OUTPUT_SOURCE),
        oid('APC', '1.3.6.1.4.1.318.1.1.1.4.1.1.0', [6, 9, 10], APC_OUTPUT),
        oid('Eaton', '1.3.6.1.4.1.534.1.4.5.0', [4], OUTPUT_SOURCE),
        oid('CyberPower', '1.3.6.1.4.1.3808.1.1.1.4.1.1.0', [6], CP_OUTPUT),
      ],
    },
  },
  {
    key: 'cpu',
    name: 'CPU busy',
    severity: 'warning',
    about: 'CPU load stays at 90% or more (from what SNMP and Zabbix monitors already collect).',
    config: { checks: 3, readings: [{ source: 'cpu', op: '>=', value: 90 }] },
  },
  {
    key: 'disk',
    name: 'Disk almost full',
    severity: 'warning',
    about: 'The fullest disk is 90% full or more.',
    config: { readings: [{ source: 'disk', op: '>=', value: 90 }] },
  },
  {
    key: 'memory',
    name: 'Memory almost full',
    severity: 'info',
    about: 'Memory use stays at 95% or more.',
    config: { checks: 3, readings: [{ source: 'memory', op: '>=', value: 95 }] },
  },
  {
    key: 'cert',
    name: 'Certificate expiring',
    severity: 'warning',
    about: 'An HTTPS monitor’s certificate expires within 14 days (read with every check).',
    config: { readings: [{ source: 'cert', op: '<', value: 14 }] },
  },
  {
    key: 'domain',
    name: 'Domain expiring',
    severity: 'warning',
    about: 'The domain an HTTP(S) monitor’s address is under expires within 30 days (looked up with the registry twice a day).',
    config: { readings: [{ source: 'domain', op: '<', value: 30 }] },
  },
  {
    key: 'slow',
    name: 'Slow response',
    severity: 'warning',
    about: 'A check takes a second or more, three checks in a row (any monitor with a check).',
    config: { checks: 3, readings: [{ source: 'response', op: '>=', value: 1000 }] },
  },
  {
    key: 'blank',
    name: '',
    severity: 'warning',
    about: 'Start empty: choose what to read (response time, the check’s message, an HTTP status, a DNS answer, an entity’s state or attribute, an SNMP value or Zabbix item, CPU, memory, a disk, an interface, days left on a certificate or domain…) and when it means a problem: a threshold, or text it is, isn’t or contains. Any monitor’s Readings card does this too, with + Problem.',
    config: { readings: [{ source: 'response', op: '>=', value: '' }] },
  },
];

// The reading sources by what they read from, for the form's menu.
const SOURCE_GROUPS = [
  ['Any monitor', ['response', 'message']],
  ['HTTP(S)', ['status', 'size', 'cert', 'domain']],
  ['DNS', ['records']],
  ['Home Assistant', ['state', 'attribute', 'sensor', 'fact']],
  ['Minecraft', ['players', 'version']],
  ['SNMP, Zabbix and Home Assistant', ['cpu', 'memory', 'disk', 'resource', 'uptime']],
  ['SNMP', ['oid', 'interface']],
  ['Zabbix', ['item']],
];
// What a reading without a name to fill in reads, in a few words.
const SOURCE_NOTE = {
  response: 'how long its check took',
  message: 'what its check says (the card’s text)',
  cert: 'days until its certificate expires',
  domain: 'days until its domain expires',
  status: 'the HTTP status its check got',
  size: 'the size of the response',
  records: 'what the DNS query answered',
  state: 'the entity’s state',
  players: 'from the server’s status',
  version: 'from the server’s status',
  cpu: 'from the SNMP or Zabbix check',
  memory: 'from the SNMP or Zabbix check',
  disk: 'the fullest one',
  uptime: 'since the device last started',
  fact: 'what Home Assistant says about itself (Version, Core update, Healthy…)',
  sensor: 'one of its System Monitor integration’s sensors, by entity id',
};
// " ms", "%", " days": after a number.
const unitText = (r) => {
  const { units } = kindOf(r);
  return !units ? '' : units === '%' ? '%' : ` ${units}`;
};
// A new reading of `source`, with a test that suits it.
export function freshReading(source, extra = {}) {
  const r = { source, ...extra };
  if (FIELDS[source]?.fields && !r.field) r.field = Object.keys(FIELDS[source].fields)[0];
  const { kind } = kindOf(r);
  const start = { cert: 14, domain: 30, cpu: 90, memory: 95, disk: 90, resource: 90, util: 90 };
  if (kind === 'text' || kind === 'any') return { ...r, op: 'in', values: [] };
  if (kind === 'days') return { ...r, op: '<', value: start[source] ?? 14 };
  return { ...r, op: '>=', value: start[r.field ?? source] ?? '' };
}
// Where to pick a value on a monitor: All data, for SNMP and Zabbix; the
// monitor's Readings card for the rest.
const pickHref = (m, defId) => (m.type === 'snmp' || m.type === 'zabbix' ? `#/monitor/${m.id}/${m.type === 'zabbix' ? 'items' : 'snmp'}?pick=${defId}` : null);

// What the MIB library knows about an OID (name, enums), cached.
const mibInfo = new Map();
function lookupOid(o) {
  if (!mibInfo.has(o)) mibInfo.set(o, api(`mibs/object?oid=${encodeURIComponent(o)}`).catch(() => null));
  return mibInfo.get(o);
}

const valueName = (r, v) => r.names?.[v] ?? null;

// What a reading tests, as text: "is battery (5)", "is at least 90".
function readingWhen(r) {
  if (LIST_OPS.has(r.op)) {
    const vals = r.values.map((v) => (valueName(r, v) ? `${valueName(r, v)} (${v})` : r.op.endsWith('contains') ? `“${v}”` : String(v)));
    return r.op === 'in' && vals.length === 1 ? `is ${vals[0]}` : `${OP_LABEL[r.op]} ${vals.join(r.op === 'contains' || r.op === 'in' ? ' or ' : ', ')}`;
  }
  return `${OP_LABEL[r.op]} ${r.value}${unitText(r)}`;
}

// "UPS-MIB (standard): 1.3.6.1.2.1.33.1.4.1.0 is battery (5)"
function readingText(r) {
  return `${r.label ? `${r.label}: ` : ''}${readingName(r)} ${readingWhen(r)}`;
}

// The "Problem when it [op] [values]" line of a reading, and the MIB name
// under it. look() (re)fetches what the MIB library knows about its OID.
export function readingTest(r, repaint) {
  const isList = LIST_OPS.has(r.op);
  const { kind } = kindOf(r);
  if (!opsFor(kind).includes(r.op)) Object.assign(r, freshReading(r.source, { ...r, op: undefined, value: undefined, values: undefined }));
  const enumsBox = h('div', { class: 'reading-values' });
  const paintValues = (enums) => {
    if (!isList) {
      return fill(enumsBox, h('input', {
        type: 'number', class: 'reading-num', value: r.value ?? '', 'aria-label': 'Value', step: 'any',
        oninput: (e) => { r.value = e.target.value === '' ? '' : Number(e.target.value); },
      }), h('span', { class: 'muted small' }, r.units || unitText(r).trim()));
    }
    const names = { ...(enums ?? {}), ...(r.names ?? {}) };
    const all = Object.keys(names).sort((a, b) => Number(a) - Number(b));
    const chip = (k) => {
      const on = r.values.some((v) => String(v) === k);
      return h('button', {
        type: 'button',
        class: `rule-opt${on ? ' on' : ''}${String(r.current) === k ? ' now' : ''}`,
        'aria-pressed': String(on),
        title: String(r.current) === k ? 'Its value now' : null,
        onclick: () => {
          r.values = on ? r.values.filter((v) => String(v) !== k) : [...r.values, Number.isNaN(Number(k)) ? k : Number(k)];
          if (!r.names?.[k] && enums?.[k]) r.names = { ...(r.names ?? {}), [k]: enums[k] };
          paintValues(enums);
        },
      }, h('span', { class: 'rule-tick', 'aria-hidden': 'true' }, on ? '✓' : ''), names[k], h('span', { class: 'muted small' }, ` ${k}`));
    };
    if (all.length) {
      // A long list shows only the picked values until asked.
      const picked = (k) => r.values.some((v) => String(v) === k);
      const keys = all.length > 8 && !enumsBox.showAll && all.some(picked) ? all.filter(picked) : all;
      const more = keys.length < all.length
        ? h('button', { type: 'button', class: 'linkish small', onclick: () => { enumsBox.showAll = true; paintValues(enums); } }, `Show all ${all.length} values`)
        : null;
      return fill(enumsBox, keys.map(chip), more);
    }
    const input = h('input', {
      class: 'reading-list',
      value: r.values.join(', '),
      placeholder: kind === 'text' ? (r.op.endsWith('contains') ? 'e.g. error, timeout' : 'e.g. offline, unavailable') : 'e.g. 3, 5',
      'aria-label': 'Values, separated by commas',
      oninput: (e) => { r.values = e.target.value.split(',').map((v) => v.trim()).filter(Boolean).map((v) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v)); },
    });
    // a short text it reads now, one click away
    const now = r.current == null || Array.isArray(r.current) ? null : String(r.current);
    const useNow = now && now.length <= 60 && !r.values.some((v) => String(v).toLowerCase() === now.toLowerCase())
      ? h('button', { type: 'button', class: 'linkish small', title: 'Add the value it reads now', onclick: () => { r.values = [...r.values, now]; paintValues(enums); } }, `+ “${now}” (now)`)
      : null;
    fill(enumsBox, input, useNow, h('span', { class: 'muted small' }, r.op.endsWith('contains') ? 'any of these, separated by commas; any case' : 'separated by commas; any case'));
  };
  const mib = h('div', { class: 'reading-mib small muted' });
  const look = () => {
    if (r.source !== 'oid' || !/^\.?\d+(\.\d+)+$/.test(r.oid ?? '')) {
      fill(mib);
      return paintValues(null);
    }
    lookupOid(r.oid.replace(/^\./, '')).then((info) => {
      fill(mib, info ? `${info.module ? `${info.module}::` : ''}${info.name}${info.units ? ` (${info.units})` : ''}` : r.names ? '' : 'Not in the MIB library: type the values');
      paintValues(info?.enums ?? null);
    });
  };
  const test = h('div', { class: 'reading-test' },
    h('span', { class: 'muted small' }, 'Problem when it'),
    h('select', {
      'aria-label': 'Test',
      onchange: (e) => {
        const op = e.target.value;
        const toList = LIST_OPS.has(op);
        Object.assign(r, toList === isList ? { op } : toList ? { op, values: [], value: undefined } : { op, value: '', values: undefined });
        repaint();
      },
    }, opsFor(kind).map((k) => h('option', { value: k, selected: r.op === k }, OP_LABEL[k]))),
    enumsBox);
  return { test, mib, look };
}

// "Only devices with sysObjectID …" / "Only UPS Library"
function whereText(w, nameOf) {
  const parts = [];
  if (w.sysObjectId) parts.push(`devices with sysObjectID ${w.sysObjectId}`);
  if (w.monitorIds?.length) parts.push(w.monitorIds.map(nameOf).join(', '));
  return `Only for ${parts.join(', and only ')}`;
}

// "SNMP and Zabbix monitors", "HTTPS monitors": what a definition's readings fit.
function fitsText(readings) {
  const sources = new Set((readings ?? []).map((r) => r.source));
  if (sources.has('response') || sources.has('message')) return 'monitors (but groups)';
  const types = [...new Set([...sources].flatMap((s) => FIELDS[s]?.types ?? []))];
  const httpOnly = (s) => [...sources].every((x) => x === s || !FIELDS[x]?.types.includes('http'));
  const names = types.map((t) => (t !== 'http' ? TYPE_LABEL[t]
    : httpOnly('cert') ? 'HTTPS' : httpOnly('domain') ? 'HTTP(S) monitors with a registered domain' : TYPE_LABEL.http));
  if (!names.length) return 'monitors its readings fit';
  const last = names.pop();
  const list = names.length ? `${names.join(', ')} and ${last}` : last;
  return list.endsWith('domain') ? list : `${list} monitors`;
}

// ---- picking monitors by tag ---------------------------------------------------

// Tag pills with any/all, or an expression (Advanced). `value` is
// { tagIds, tagMatch, tagExpr }; onChange gets a new one. `count(test)`
// describes how many monitors match. Also the scope of a viewer (users.js).
// `types`: [{ key, label }] lets an expression name monitor types too
// (`type:http`), as Flows' filter does; count's test then takes (tagIds, type).
export function tagScope(box, { value, tags, onChange, count, none = 'No tags picked: every monitor.', id, types = null }) {
  const opts = { types: types ? TYPES : null };
  const paint = (exprMode) => {
    if (exprMode) {
      const pillsText = tags().filter((t) => value.tagIds.includes(t.id)).map((t) => exprName(t.name)).join(value.tagMatch === 'all' ? ' & ' : ' | ');
      const ed = h('div', { class: 'scope-expr' });
      tagExprEditor(ed, {
        value: value.tagExpr || pillsText,
        tags,
        describe: (expr) => (expr ? count(expr.test) : none),
        applyLabel: 'Use',
        onApply: (text) => onChange(text ? { tagIds: [], tagMatch: value.tagMatch, tagExpr: text } : { tagIds: [], tagMatch: value.tagMatch, tagExpr: '' }),
        onCancel: () => (value.tagExpr ? onChange({ ...value }) : paint(false)),
        example: 'means the UPSes at either site.',
        placeholder: types ? 'UPS & (Main | Annex) | type:snmp' : 'UPS & (Main | Annex)',
        id,
        types,
      });
      return fill(box, ed);
    }
    if (value.tagExpr) {
      const bad = parseTagExpr(value.tagExpr, tags(), opts)?.error;
      return fill(box, h('div', { class: 'scope-line' },
        h('code', { class: `rule-expr${bad ? ' bad' : ''}` }, value.tagExpr),
        h('button', { type: 'button', class: 'linkish', onclick: () => paint(true) }, 'Edit'),
        h('button', { type: 'button', class: 'linkish', onclick: () => onChange({ tagIds: [], tagMatch: 'any', tagExpr: '' }) }, 'Clear'),
        h('span', { class: 'muted small' }, bad ?? count(parseTagExpr(value.tagExpr, tags(), opts).test))));
    }
    const picked = value.tagIds;
    const any = picked.length > 0;
    const test = ruleTagTest(value, tags(), opts);
    fill(box,
      tags().length
        ? h('div', { class: 'tag-filter scope-tags' },
          tags().map((t) => {
            const on = picked.includes(t.id);
            return tagPill(t, {
              cls: on ? 'on' : any ? 'off' : '',
              pressed: String(on),
              onclick: () => onChange({ ...value, tagExpr: '', tagIds: on ? picked.filter((x) => x !== t.id) : [...picked.filter((x) => tags().some((y) => y.id === x)), t.id] }),
            });
          }),
          picked.length > 1 ? matchToggle(value.tagMatch, (mode) => onChange({ ...value, tagMatch: mode })) : null)
        : h('p', { class: 'muted small' }, 'No tags yet. ', h('a', { href: '#/settings/tags' }, 'Make some'), ' to pick monitors by tag.'),
      h('div', { class: 'scope-line' },
        h('span', { class: 'muted small' }, test.error ? test.error : any ? count(test.test) : none),
        any ? h('button', { type: 'button', class: 'linkish', onclick: () => onChange({ tagIds: [], tagMatch: 'any', tagExpr: '' }) }, 'Clear') : null,
        tags().length || types ? h('button', { type: 'button', class: 'linkish', title: types ? 'Combine tags and monitor types with and, or and not' : 'Combine tags with and, or and not', onclick: () => paint(true) }, 'Advanced') : null));
  };
  paint(false);
}

// ---- the Problems section -------------------------------------------------------

export const PROBLEM_KINDS = {
  down: {
    label: 'Built in',
    text: 'A monitor fails its check (after its retries) while everything it depends on is up. One alert names it and lists every monitor cut off below it. Reminders follow if the monitor has a reminder interval.',
  },
  value: { label: 'Value check', text: '' },
};

// Settings → Problem definitions: what counts as a problem, for notification
// rules to alert on (their own page since 0.28; they were part of
// Notifications).
export async function renderProblemDefinitions(main, { state }) {
  const problems = await api('problems');
  const box = h('div', { class: 'problem-list' });
  // a definition started from a value in a monitor's All data or Items
  const draft = takeDraftDefinition();
  const ctl = renderProblemsSection(box, { state, problems, onChanged: () => renderProblemDefinitions(main, { state }), draft });
  fill(main, h('div', { class: 'stack' },
    h('div', { class: 'page-head' },
      h('h1', null, 'Problem definitions'),
      h('p', { class: 'muted' }, 'What counts as a problem, for notification rules to alert on (Notifications). Besides a monitor going down, a definition can watch anything a monitor measures (response time, its check’s message, an HTTP status, a certificate’s days left, an entity’s state, an SNMP value, a Zabbix item, CPU, a disk, an interface…) on the monitors you pick, by name or by tag. Wherever its test holds, that monitor has an open problem. A monitor’s Readings card makes one from any value with + Problem.')),
    h('div', { class: 'page-head section-head' },
      h('h2', null, 'Definitions'),
      h('button', { class: 'btn primary', onclick: () => ctl.add() }, '+ Add definition')),
    box));
  if (draft) requestAnimationFrame(() => box.querySelector('.problem-form')?.scrollIntoView({ block: 'start' }));
}

// box: where the cards go; addBtn: the section's "+ Add problem" button.
// onChanged(deleted?) after a save or delete (rules may have changed).
export function renderProblemsSection(box, { state, problems, onChanged, draft = null }) {
  let editing = null; // { id: problem id | 'new', draft }
  const tags = () => state.tags;
  const name = (id) => state.byId.get(id)?.name ?? `#${id}`;
  // How many monitors a tag filter picks that the readings can read, and how many it can't.
  const readCount = (test, readings) => {
    const list = state.monitors.filter((m) => readsFrom(readings, m) && m.active && test(m.tags, m.type));
    const others = state.monitors.filter((m) => !readsFrom(readings, m) && m.type !== 'group' && test(m.tags, m.type)).length;
    return `${list.length} monitor${list.length === 1 ? '' : 's'} its readings fit match${list.length === 1 ? 'es' : ''}${others ? `, and ${others} they don't fit` : ''}.`;
  };
  const picked = (c) => Boolean(c.tagExpr || c.tagIds?.length || c.monitorIds?.length);
  const monChip = (id) => {
    const m = state.byId.get(id);
    return m ? h('a', { class: 'chip link', href: `#/monitor/${id}` }, h('span', { class: `dot ${m.status}` }), iconEl(m.icon, 14), m.name)
      : h('span', { class: 'chip gone', title: 'Deleted since: it matches nothing' }, `#${id}`);
  };

  function tagView(c) {
    if (c.tagExpr) return h('code', { class: 'rule-expr' }, c.tagExpr);
    const live = tags().filter((t) => c.tagIds.includes(t.id));
    if (!live.length) return h('span', { class: 'notif-unused' }, 'deleted tags');
    return [live.length > 1 ? h('span', { class: 'filter-match', title: TAG_MATCH[c.tagMatch].title }, matchIcon(c.tagMatch)) : null, live.map((t) => tagPill(t))];
  }
  function scopeView(p) {
    const c = p.config;
    if (!picked(c)) return h('span', null, `all ${fitsText(c.readings)}`);
    const mons = c.monitorIds?.length ? h('span', { class: 'chips problem-scope-mons' }, c.monitorIds.map(monChip)) : null;
    const word = c.tagExpr ? 'matching' : 'tagged';
    const tagged = c.tagExpr || c.tagIds?.length ? [h('span', { class: 'muted' }, mons ? ` and monitors ${word} ` : `monitors ${word} `), tagView(c)] : null;
    return [mons, tagged];
  }

  function coverageView(p) {
    const cov = p.coverage ?? { monitors: [], waiting: [], notSnmp: [] };
    const by = (s) => cov.monitors.filter((x) => x.state === s);
    const open = by('open');
    const unknown = by('unknown');
    const canPick = (x) => Boolean(pickHref(state.byId.get(x.monitorId) ?? { id: x.monitorId, type: 'snmp' }, p.id));
    const pickable = unknown.filter(canPick);
    const unpickable = unknown.filter((x) => !canPick(x));
    const total = cov.monitors.length + cov.waiting.length;
    const link = (id, extra) => h('a', { href: `#/monitor/${id}`, class: 'problem-mon' }, name(id), extra ? h('span', { class: 'muted' }, ` · ${extra}`) : null);
    if (!total && !cov.notSnmp.length) return h('p', { class: 'small notif-unused' }, `Watches no monitors yet: ${picked(p.config) ? 'none of the monitors it’s for are' : 'there are no'} ${fitsText(p.config.readings)}.`);
    return h('div', { class: 'problem-cov' },
      h('p', { class: 'small' },
        `Watching ${total} monitor${total === 1 ? '' : 's'}: `,
        h('strong', { class: open.length ? `sev-text-${p.severity}` : '' }, `${open.length} problem${open.length === 1 ? '' : 's'} open`),
        ` · ${by('ok').length} OK`,
        unknown.length ? [' · ', h('span', { class: 'problem-unknown' }, `${unknown.length} can't be read`)] : null,
        cov.waiting.length ? ` · ${cov.waiting.length} not checked yet` : null),
      open.length ? h('div', { class: 'problem-mons' }, open.map((x) => link(x.monitorId, x.value))) : null,
      unknown.length || cov.notSnmp.length
        ? h('details', { class: 'problem-gaps' },
          h('summary', null, `${unknown.length + cov.notSnmp.length} monitor${unknown.length + cov.notSnmp.length === 1 ? '' : 's'} can't be checked`),
          pickable.length ? h('p', { class: 'small muted' }, 'These answer none of the readings. Pick the value that tells from the device\'s data, and it becomes another reading:') : null,
          pickable.length ? h('div', { class: 'problem-mons' }, pickable.map((x) => h('span', null, link(x.monitorId), ' ', h('a', { class: 'small pick-link', href: pickHref(state.byId.get(x.monitorId) ?? { id: x.monitorId, type: 'snmp' }, p.id) }, 'Pick a value')))) : null,
          unpickable.length ? h('p', { class: 'small muted' }, 'Checked, but without an answer to any reading (a certificate not seen yet, a domain whose registry doesn’t publish its expiry, an attribute it doesn’t have; each monitor’s Readings say what it has):') : null,
          unpickable.length ? h('div', { class: 'problem-mons' }, unpickable.map((x) => link(x.monitorId))) : null,
          cov.notSnmp.length ? h('p', { class: 'small muted' }, 'Picked, but none of its readings fit them (not the right kind of monitor, or an address without HTTPS or a registered domain):') : null,
          cov.notSnmp.length ? h('div', { class: 'problem-mons' }, cov.notSnmp.map((id) => link(id))) : null)
        : null);
  }

  function card(p) {
    const kind = PROBLEM_KINDS[p.kind] ?? { label: p.kind, text: '' };
    const busy = Boolean(editing);
    if (p.kind === 'down') {
      return h('div', { class: 'card problem' },
        h('div', { class: 'problem-main' },
          h('h3', null, p.name, ' ', sevBadge('severe'), ' ', h('span', { class: 'problem-kind' }, kind.label)),
          h('p', { class: 'muted small' }, kind.text),
          h('p', { class: 'small' }, p.config.recovery === false ? 'No resolved alert when it comes back up.' : 'A resolved alert follows when it comes back up.')),
        h('div', { class: 'actions' }, h('button', { class: 'btn', disabled: busy, onclick: () => startEdit(p) }, 'Edit')));
    }
    const c = p.config;
    return h('div', { class: 'card problem' },
      h('div', { class: 'problem-main' },
        h('h3', null, p.name, ' ', sevBadge(p.severity), ' ', h('span', { class: 'problem-kind' }, kind.label)),
        h('div', { class: 'problem-scope small' }, h('span', { class: 'muted' }, 'For '), scopeView(p)),
        h('ul', { class: 'problem-readings' }, c.readings.map((r) => h('li', null, readingText(r), r.where ? h('span', { class: 'reading-where-note' }, ` · ${whereText(r.where, name)}`) : null))),
        h('p', { class: 'small muted' }, [
          c.checks > 1 ? `Opens after ${c.checks} checks in a row.` : 'Opens on the first check that shows it.',
          c.downstream ? ' Its alert lists everything downstream.' : '',
          c.recovery === false ? ' No resolved alert.' : ' A resolved alert follows when it clears.',
        ].join('')),
        coverageView(p)),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', disabled: busy, onclick: () => startEdit(p) }, 'Edit'),
        h('button', { class: 'btn danger ghost', disabled: busy, onclick: () => remove(p) }, 'Delete')));
  }

  function startEdit(p) {
    editing = { id: p.id, draft: structuredClone(p), kind: p.kind };
    paint();
  }

  function startNew(preset) {
    const tag = preset.tag && tags().find((t) => t.name.toLowerCase() === preset.tag.toLowerCase());
    editing = {
      id: 'new',
      kind: 'value',
      draft: {
        name: preset.name,
        severity: preset.severity,
        config: { tagIds: tag ? [tag.id] : [], tagMatch: 'any', tagExpr: '', checks: 1, recovery: true, downstream: false, ...structuredClone(preset.config) },
      },
    };
    paint();
    box.querySelector('.problem-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function chooser() {
    modalChooser((preset) => startNew(preset));
  }

  function remove(p) {
    api('rules').then((rules) => {
      const only = rules.filter((r) => r.problemIds.length === 1 && r.problemIds[0] === p.id).length;
      confirmDialog(`Delete ${p.name}?`,
        `Its open problems are dropped without a resolved alert.${only ? ` ${only} rule${only === 1 ? '' : 's'} that only alert${only === 1 ? 's' : ''} about it ${only === 1 ? 'is' : 'are'} deleted too.` : ''}`,
        'Delete', async () => {
          await api(`problems/${p.id}`, { method: 'DELETE' });
          toast('Problem definition deleted', 'success');
          onChanged();
        });
    });
  }

  async function save() {
    const isNew = editing.id === 'new';
    try {
      const body = { name: editing.draft.name, severity: editing.draft.severity, config: editing.draft.config };
      await api(isNew ? 'problems' : `problems/${editing.id}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(isNew ? 'Problem definition added' : 'Saved', 'success');
      editing = null;
      onChanged();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function downForm() {
    const d = editing.draft;
    return h('form', {
      class: 'card form problem-form',
      onsubmit: (e) => {
        e.preventDefault();
        save();
      },
    },
    h('h3', null, `Edit ${d.name}`),
    h('div', { class: 'field' },
      h('label', { for: 'p-name' }, 'Name'),
      h('input', { id: 'p-name', value: d.name, oninput: (e) => { d.name = e.target.value; } })),
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: d.config.recovery !== false, onchange: (e) => { d.config.recovery = e.target.checked; } }),
      h('span', null, 'Send a resolved alert when the monitor comes back up')),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: cancel }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Save')));
  }

  function cancel() {
    editing = null;
    paint();
  }

  // One way to read the value.
  function readingRow(r, i, list, repaint) {
    const set = (patch) => {
      Object.assign(r, patch);
      repaint();
    };
    const { test, mib, look } = readingTest(r, repaint);
    let timer;
    const row = h('div', { class: 'reading' },
      h('div', { class: 'reading-head' },
        h('span', { class: 'reading-n' }, i + 1),
        h('select', {
          'aria-label': 'Read',
          onchange: (e) => {
            const next = freshReading(e.target.value, r.label ? { label: r.label } : {});
            for (const k of Object.keys(r)) delete r[k];
            set(next);
          },
        }, SOURCE_GROUPS.map(([group, keys]) => h('optgroup', { label: group },
          keys.map((k) => h('option', { value: k, selected: r.source === k }, FIELDS[k].label))))),
        FIELDS[r.source]?.fields ? h('select', {
          'aria-label': 'What to read of it',
          onchange: (e) => set(freshReading(r.source, { name: r.name, label: r.label, field: e.target.value })),
        }, Object.entries(FIELDS[r.source].fields).map(([k, f]) => h('option', { value: k, selected: r.field === k }, f.label))) : null,
        r.source === 'oid'
          ? h('input', {
            class: 'reading-oid',
            value: r.oid ?? '',
            placeholder: '1.3.6.1.2.1.33.1.4.1.0',
            spellcheck: false,
            'aria-label': 'OID',
            oninput: (e) => {
              r.oid = e.target.value.trim();
              clearTimeout(timer);
              timer = setTimeout(look, 350);
            },
          })
          : FIELDS[r.source]?.param ? h('input', {
            class: 'reading-oid',
            value: r[FIELDS[r.source].param] ?? '',
            placeholder: FIELDS[r.source].placeholder ?? '',
            spellcheck: false,
            'aria-label': r.source === 'item' ? 'Zabbix item key' : r.source === 'attribute' ? 'Attribute' : r.source === 'interface' ? 'Interface name' : 'Disk name',
            oninput: (e) => { r[FIELDS[r.source].param] = e.target.value.trim(); },
          })
            : h('span', { class: 'reading-oid muted small' }, SOURCE_NOTE[r.source] ?? ''),
        h('input', { class: 'reading-label', value: r.label ?? '', placeholder: 'Label (optional)', 'aria-label': 'Label', oninput: (e) => { r.label = e.target.value; } }),
        h('span', { class: 'reading-tools' },
          i > 0 ? h('button', { type: 'button', class: 'icon-btn', title: 'Try this one earlier', 'aria-label': 'Move up', onclick: () => { list.splice(i - 1, 0, list.splice(i, 1)[0]); repaint(); } }, '↑') : null,
          list.length > 1 ? h('button', { type: 'button', class: 'icon-btn', title: 'Remove', 'aria-label': 'Remove reading', onclick: () => { list.splice(i, 1); repaint(); } }, '×') : null)),
      test,
      r.where ? h('div', { class: 'reading-where small' },
        whereText(r.where, name), ' ',
        h('button', { type: 'button', class: 'linkish', onclick: () => set({ where: undefined }) }, 'Use it for any device')) : null,
      mib);
    look();
    return row;
  }

  function valueForm() {
    const d = editing.draft;
    const c = d.config;
    c.monitorIds ??= [];
    const monsBox = h('div', { class: 'scope-mons' });
    const scopeBox = h('div', { class: 'scope' });
    const scopeSum = h('p', { class: 'muted small scope-sum' });
    const readingsBox = h('div', { class: 'readings' });
    const types = TYPES.filter((k) => state.monitors.some((m) => m.type === k)).map((key) => ({ key, label: TYPE_LABEL[key] }));
    const paintSum = () => {
      const tagged = c.tagExpr || c.tagIds.length;
      if (!picked(c)) return fill(scopeSum, `No monitors or tags picked: all ${fitsText(c.readings)}.`);
      const t = tagged ? ruleTagTest(c, tags(), { types: TYPES }) : null;
      const ids = new Set(c.monitorIds);
      const n = state.monitors.filter((m) => m.active && readsFrom(c.readings, m) && (ids.has(m.id) || (t && !t.error && t.test(m.tags, m.type)))).length;
      fill(scopeSum, `Watches ${n} monitor${n === 1 ? '' : 's'}${c.monitorIds.length && tagged ? ': the ones picked by name, and the ones the tags pick' : ''}.`);
    };
    const paintMons = () => {
      const ids = new Set(c.monitorIds);
      const candidates = state.monitors.filter((m) => !ids.has(m.id) && m.type !== 'group' && readsFrom(c.readings, m)).sort((a, b) => a.name.localeCompare(b.name));
      fill(monsBox,
        c.monitorIds.length ? h('div', { class: 'chips' }, c.monitorIds.map((id) => h('span', { class: 'chip' },
          h('span', { class: `dot ${state.byId.get(id)?.status ?? 'paused'}` }), name(id),
          h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${name(id)}`, onclick: () => { c.monitorIds = c.monitorIds.filter((x) => x !== id); paintMons(); paintSum(); } }, '×')))) : null,
        h('select', {
          class: 'adder',
          'aria-label': 'Add a monitor',
          onchange: (e) => {
            if (!e.target.value) return;
            c.monitorIds = [...c.monitorIds, Number(e.target.value)];
            paintMons();
            paintSum();
          },
        }, h('option', { value: '' }, candidates.length ? '+ Add a monitor…' : 'No other monitor its readings fit'),
        candidates.map((m) => h('option', { value: m.id }, `${m.name} · ${TYPE_LABEL[m.type] ?? m.type}`))));
    };
    const paintScope = () => {
      tagScope(scopeBox, {
        value: { tagIds: c.tagIds, tagMatch: c.tagMatch, tagExpr: c.tagExpr },
        tags,
        types,
        count: (test) => readCount(test, c.readings),
        none: 'No tags picked.',
        id: 'problem-expr',
        onChange: (v) => {
          Object.assign(c, v);
          paintScope();
        },
      });
      paintMons();
      paintSum();
    };
    const paintReadings = () => {
      fill(readingsBox, c.readings.map((r, i) => readingRow(r, i, c.readings, paintReadings)));
      if (scopeBox.isConnected) paintScope(); // what they fit may have changed
    };
    paintScope();
    paintReadings();
    const sevPick = h('div', { class: 'sev-pick', role: 'radiogroup', 'aria-label': 'Severity' });
    const paintSev = () => fill(sevPick, SEV_KEYS.map((k) => h('button', {
      type: 'button',
      role: 'radio',
      'aria-checked': String(d.severity === k),
      class: `sev-opt sev-${k}${d.severity === k ? ' on' : ''}`,
      onclick: () => {
        d.severity = k;
        paintSev();
      },
    }, SEVERITIES[k].label)));
    paintSev();
    const SEV_HELP = { info: 'Listed under Unresolved; nothing changes in Flows.', warning: 'Its monitor pulses yellow in Flows.', severe: 'Its monitor pulses red in Flows.' };
    return h('form', {
      class: 'card form problem-form',
      onsubmit: (e) => {
        e.preventDefault();
        save();
      },
    },
    h('h3', null, editing.id === 'new' ? 'New problem definition' : `Edit ${d.name}`),
    h('div', { class: 'field' },
      h('label', { for: 'p-name' }, 'Name'),
      h('input', { id: 'p-name', value: d.name, placeholder: 'e.g. UPS battery low', oninput: (e) => { d.name = e.target.value; } })),
    h('div', { class: 'field' },
      h('label', null, 'Severity'),
      sevPick,
      h('p', { class: 'muted small sev-help' }, SEV_KEYS.map((k) => h('span', null, h('strong', null, `${SEVERITIES[k].label}: `), SEV_HELP[k], ' ')))),
    h('div', { class: 'field' },
      h('label', null, 'For these monitors'),
      monsBox),
    h('div', { class: 'field' },
      h('label', null, 'And monitors by tag (or type, under Advanced)'),
      scopeBox,
      scopeSum),
    h('div', { class: 'field' },
      h('label', null, 'Readings'),
      h('p', { class: 'muted small' }, 'What to read, and when it means a problem. Different makes report the same thing in different places, so there can be several: each monitor uses the first reading that fits it and that it answers; one that answers none shows up as "can\'t be read".'),
      readingsBox,
      h('button', { type: 'button', class: 'btn small', onclick: () => { c.readings.push(freshReading(c.readings.at(-1)?.source ?? 'response')); paintReadings(); } }, '+ Add reading')),
    h('div', { class: 'field problem-opts' },
      h('label', { class: 'check' },
        h('span', null, 'Open after'),
        h('input', { type: 'number', min: 1, max: 20, value: c.checks ?? 1, class: 'reading-num', 'aria-label': 'Checks in a row', oninput: (e) => { c.checks = Number(e.target.value) || 1; } }),
        h('span', null, 'checks in a row (more rides out short blips, such as a UPS self-test)')),
      h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: c.downstream === true, onchange: (e) => { c.downstream = e.target.checked; } }),
        h('span', null, 'Include downstream monitors in the alert', h('span', { class: 'muted small' }, ' — they keep running, but you can get ready for what\'s behind it'))),
      h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: c.recovery !== false, onchange: (e) => { c.recovery = e.target.checked; } }),
        h('span', null, 'Send a resolved alert when it clears'))),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: cancel }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, editing.id === 'new' ? 'Add definition' : 'Save')));
  }

  function paint() {
    fill(box,
      editing?.id === 'new' ? valueForm() : null,
      problems.map((p) => (editing?.id === p.id ? (p.kind === 'down' ? downForm() : valueForm()) : card(p))));
  }

  if (draft) startNew(draft);
  else paint();
  return { add: chooser, busy: () => Boolean(editing) };
}

// "+ Add problem": pick a ready-made one (or start blank).
function modalChooser(onPick) {
  let close = () => {};
  const list = h('div', { class: 'preset-list' },
    h('p', { class: 'muted small' }, 'Start from one of these and change anything you like. Each monitor where it holds has an open problem.'),
    PRESETS.map((p) => h('button', {
      type: 'button',
      class: 'preset',
      onclick: () => {
        close();
        onPick(p);
      },
    },
    h('span', { class: 'preset-name' }, p.name || 'Custom', p.key === 'blank' ? null : sevBadge(p.severity)),
    h('span', { class: 'muted small' }, p.about),
    p.key !== 'blank' && p.config.readings[0].source === 'oid'
      ? h('span', { class: 'preset-reads small' }, `Reads ${p.config.readings.map((r) => r.label).join(', ')}`)
      : null)));
  close = modal('New problem definition', list, []);
  list.querySelector('.preset')?.focus();
}

// ---- unresolved problems (Alerts page) -------------------------------------------

const filterState = () => {
  const f = storage('openFilter', null) ?? {};
  return {
    sev: Array.isArray(f.sev) ? f.sev.filter((s) => SEVERITIES[s]) : [],
    tagIds: Array.isArray(f.tagIds) ? f.tagIds : [],
    tagMatch: f.tagMatch === 'all' ? 'all' : 'any',
    tagExpr: typeof f.tagExpr === 'string' ? f.tagExpr : '',
  };
};

// The Unresolved table. Call the returned paint() again with fresh state.
export function unresolvedTable(box) {
  let f = filterState();
  let showTags = false;
  const save = () => store('openFilter', f);
  let last = null;

  function paint(state) {
    last = state;
    const problems = new Map((state.problems ?? []).map((p) => [p.id, p]));
    const all = (state.open ?? []).map((x) => ({ ...x, problem: problems.get(x.problemId), monitor: state.byId.get(x.monitorId) })).filter((x) => x.monitor);
    const tagTest = ruleTagTest(f, state.tags);
    const tagged = (x) => !tagTest.error && tagTest.test(x.monitor.tags);
    const sevOk = (x) => !f.sev.length || f.sev.includes(x.severity);
    const rows = all.filter((x) => sevOk(x) && tagged(x))
      .sort((a, b) => SEVERITIES[b.severity].rank - SEVERITIES[a.severity].rank || b.since - a.since);
    const counts = Object.fromEntries(SEV_KEYS.map((k) => [k, all.filter((x) => x.severity === k && tagged(x)).length]));
    const tagOn = f.tagExpr || f.tagIds.length;
    const scopeBox = h('div', { class: 'open-scope' });
    if (showTags) {
      tagScope(scopeBox, {
        value: f,
        tags: () => state.tags,
        count: (test) => {
          const n = all.filter((x) => test(x.monitor.tags)).length;
          return `${n} of ${all.length} unresolved.`;
        },
        none: 'No tags picked: every monitor.',
        id: 'open-expr',
        onChange: (v) => {
          f = { ...f, ...v };
          save();
          paint(last);
        },
      });
    }
    fill(box,
      h('div', { class: 'open-filters' },
        h('span', { class: 'tag-filter-label' }, 'Severity'),
        SEV_KEYS.slice().reverse().map((k) => {
          const on = f.sev.includes(k);
          return h('button', {
            type: 'button',
            class: `sev-opt sev-${k}${on ? ' on' : ''}`,
            'aria-pressed': String(on),
            onclick: () => {
              f.sev = on ? f.sev.filter((s) => s !== k) : [...f.sev, k];
              save();
              paint(last);
            },
          }, SEVERITIES[k].label, h('span', { class: 'sev-count' }, counts[k]));
        }),
        h('span', { class: 'open-sep' }),
        h('button', {
          type: 'button',
          class: `btn small${tagOn ? ' on' : ''}`,
          'aria-expanded': String(showTags),
          onclick: () => {
            showTags = !showTags;
            paint(last);
          },
        }, tagOn ? 'Tags: filtered' : 'Filter by tag', ' ▾'),
        f.sev.length || tagOn
          ? h('button', { type: 'button', class: 'linkish', onclick: () => { f = { sev: [], tagIds: [], tagMatch: 'any', tagExpr: '' }; save(); paint(last); } }, 'Show all')
          : null),
      showTags ? scopeBox : null,
      rows.length
        ? h('div', { class: 'open-wrap' }, h('table', { class: 'open-table' },
          h('thead', null, h('tr', null, ['Severity', 'Problem', 'Monitor', 'Value', 'Since'].map((t) => h('th', null, t)))),
          h('tbody', null, rows.map((x) => h('tr', { class: `sev-row sev-${x.severity}${x.stale ? ' stale' : ''}` },
            h('td', null, sevBadge(x.severity)),
            h('td', null, x.problem?.name ?? 'Problem'),
            h('td', null,
              // a chip, like the monitor page's links: clearly something to click
              h('a', { class: 'chip link open-mon', href: `#/monitor/${x.monitorId}`, title: `Open ${x.monitor.name}` },
                h('span', { class: `dot ${x.monitor.status}` }), iconEl(x.monitor.icon, 14), x.monitor.name),
              h('span', { class: 'open-tags' }, x.monitor.tags.map((id) => state.tagById.get(id)).filter(Boolean).map((t) => tagPill(t)))),
            h('td', { class: 'open-value' }, x.value || '—', x.stale ? h('span', { class: 'muted small', title: 'The monitor is not up, so this is the last value read' }, ' (last known)') : null),
            h('td', { class: 'nowrap', title: fmtTime(x.since) }, fmtAgo(x.since).replace(' ago', '')))))))
        : h('p', { class: 'muted open-empty' }, all.length ? 'Nothing unresolved matches the filter.' : 'Nothing unresolved. Calm waters.'));
  }
  return paint;
}

// ---- the monitor page: what problems watch on it ---------------------------------

const STATE_LABEL = { open: 'Open', ok: 'OK', unknown: "Can't be read", waiting: 'Not checked yet', notSnmp: 'Nothing to read' };

// The reading a watching definition answered with (or its only one).
const answered = (x) => {
  const list = x.problem.readings;
  return x.reading != null ? list[x.reading] : list.length === 1 ? list[0] : null;
};

// One row per value problem watching the monitor (GET
// api/monitors/:id/problems), with the reading it answered.
function watchRows(list, m) {
  const oidCell = (r) => {
    if (r.source === 'item') return h('code', { class: 'mon-data-oid' }, r.key);
    if (r.source !== 'oid') return h('span', null, readingName(r));
    const name = h('span', { class: 'mon-data-name' });
    lookupOid(r.oid).then((info) => info && fill(name, info.name));
    return [name, h('code', { class: 'mon-data-oid' }, r.oid)];
  };
  return list.map((x) => {
    const readings = x.problem.readings;
    const r = answered(x);
    let data;
    if (x.state === 'notSnmp') data = h('span', { class: 'muted' }, 'None of its readings fit this monitor');
    else if (x.state === 'unknown') {
      const href = pickHref(m, x.problem.id);
      data = h('span', null, h('span', { class: 'problem-unknown' }, `Answers none of the ${readings.length} reading${readings.length === 1 ? '' : 's'}`),
        href ? [' · ', h('a', { class: 'pick-link', href }, 'Pick a value')] : null);
    } else if (r) data = h('span', { class: 'mon-data-what' }, r.label ? h('span', { class: 'mon-data-label' }, r.label) : null, oidCell(r));
    else data = h('span', { class: 'muted' }, `${readings.length} readings; the first one it answers`);
    return h('tr', { class: x.state === 'open' ? `sev-row sev-${x.problem.severity}` : '' },
      h('td', null, h('div', { class: 'mon-data-problem' }, h('span', null, x.problem.name), sevBadge(x.problem.severity))),
      h('td', null, data),
      h('td', { class: 'open-value' }, x.value || '—'),
      h('td', { class: 'small' }, r ? readingWhen(r) : '—', x.problem.checks > 1 ? h('span', { class: 'muted' }, `, ${x.problem.checks} checks in a row`) : null),
      h('td', { class: 'nowrap' }, stateBadge(x)));
  });
}

const stateBadge = (x) => [
  h('span', { class: `mon-state st-${x.state}${x.state === 'open' ? ` sev-${x.problem.severity}` : ''}` }, STATE_LABEL[x.state] ?? x.state),
  x.since && (x.state === 'open' || x.state === 'unknown') ? h('span', { class: 'muted small', title: fmtTime(x.since) }, ` · ${fmtAgo(x.since).replace(' ago', '')}`) : null,
];

// Groups of readings shown folded (there can be dozens).
const FOLDED = new Set(['Interfaces', 'Attributes', 'Home Assistant', 'System Monitor']);
const readingsOpen = new Set(); // groups unfolded, kept across redraws

// The monitor page's Readings card: everything the monitor measures
// (GET api/monitors/:id/readings, availableReadings() in src/problems.js)
// with its value now, the problem definitions that watch it, and + Problem
// (admins) to make one; then any definition reading something else (an OID
// or an item not on the page). `watch`: GET api/monitors/:id/problems.
// onPick(entry) opens pickValueDialog for a reading.
export function readingsCard(m, readings, watch, { onPick }) {
  if (!readings && !watch) return null;
  const list = readings ?? [];
  const watching = (watch ?? []).filter((x) => x.state !== 'notSnmp');
  const used = new Set();
  const defsOf = (row) => watching.filter((x) => {
    const r = answered(x);
    const hit = r && sameReading(r, row.reading);
    if (hit) used.add(x);
    return hit;
  });
  const value = (row) => {
    // "Version: 2026.11.3" says its name for alerts; the row already does
    const full = row.text ?? String(row.value ?? '—');
    const t = full.startsWith(`${row.name}: `) ? full.slice(row.name.length + 2) : full;
    return h('span', { class: 'open-value', title: t.length > 80 ? t : null }, t.length > 80 ? `${t.slice(0, 79)}…` : t);
  };
  const row = (x) => {
    const defs = defsOf(x);
    return h('tr', { class: defs.some((d) => d.state === 'open') ? `sev-row sev-${defs.find((d) => d.state === 'open').problem.severity}` : '' },
      h('td', null, x.reading.label
        ? h('span', { class: 'reading-name labelled' }, h('span', null, x.reading.label), h('code', { class: 'mon-data-oid' }, x.name))
        : h('span', { class: 'reading-name' }, x.name)),
      h('td', null, value(x)),
      h('td', null, defs.length ? h('div', { class: 'reading-defs' }, defs.map((d) => h('span', { class: 'reading-def', title: `Problem when it ${readingWhen(answered(d))}` },
        h('span', null, d.problem.name), ' ', stateBadge(d)))) : h('span', { class: 'muted small' }, '—')),
      h('td', { class: 'admin-only reading-add' }, h('button', {
        type: 'button',
        class: 'btn small',
        title: `Make a problem definition from ${x.name}`,
        onclick: () => onPick({ reading: x.reading, name: x.name, value: x.value, text: x.text, units: x.units }),
      }, '+ Problem')));
  };
  const groups = new Map();
  for (const x of list) {
    const g = x.group ?? '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  const head = h('thead', null, h('tr', null, ['Reading', 'Value now', 'Problem definitions', ''].map((t, i) => h('th', { class: i === 3 ? 'admin-only' : null }, t))));
  const tables = [...groups].map(([g, rows]) => {
    const table = h('div', { class: 'open-wrap' }, h('table', { class: 'open-table readings-table' }, head.cloneNode(true), h('tbody', null, rows.map(row))));
    if (!g) return table;
    const open = readingsOpen.has(g) || !FOLDED.has(g) || rows.some((x) => defsOf(x).length);
    return h('details', {
      class: 'readings-group',
      open,
      ontoggle: (e) => (e.target.open ? readingsOpen.add(g) : readingsOpen.delete(g)),
    }, h('summary', null, g, h('span', { class: 'muted small' }, ` (${rows.length})`)), table);
  });
  const rest = watching.filter((x) => !used.has(x)).concat((watch ?? []).filter((x) => x.state === 'notSnmp'));
  return h('section', { class: 'card mon-data' },
    h('div', { class: 'card-head' },
      h('h2', null, 'Readings'),
      h('a', { class: 'muted small admin-only', href: '#/settings/problems' }, 'Problem definitions')),
    h('p', { class: 'muted small' }, 'What this monitor’s check measures, read again on every check. ',
      h('span', { class: 'admin-only' }, '+ Problem turns one into a problem definition: a threshold for a number, or text it is, isn’t or contains.')),
    readings == null ? h('p', { class: 'muted small' }, 'Loading…') : list.length ? tables : h('p', { class: 'muted small' }, 'Nothing read yet: readings appear after its next check.'),
    rest.length ? [
      h('h3', { class: 'readings-sub' }, 'Other problem definitions watching it'),
      h('div', { class: 'open-wrap' }, h('table', { class: 'open-table' },
        h('thead', null, h('tr', null, ['Problem definition', 'Data', 'Value now', 'Problem when it', 'State'].map((t) => h('th', null, t)))),
        h('tbody', null, watchRows(rest, m)))),
    ] : null);
}

// ---- the All data browser: a value becomes a reading ---------------------------------

const DRAFT_KEY = 'upstream-kuma:newDefinition';

// A definition started from a value (pickValueDialog), for Settings →
// Problem definitions to open. Taken once.
export function takeDraftDefinition() {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null');
    sessionStorage.removeItem(DRAFT_KEY);
    return d;
  } catch {
    return null;
  }
}

// "+ Problem" on a reading: on the monitor's Readings card, or on a row of
// its All data (SNMP) or Items (Zabbix). Pick the test and either add it to
// an existing definition or make a new one right here (name, severity, and
// whether it's for this monitor or the ones tagged like it). entry: { reading
// ({ source, oid?, key?, name?, field? }), name, value, text, units } from
// the Readings card, or { oid, name, value, text } / { key, name, value,
// text, names (its value map), numeric, units } from All data; pickId: the
// definition the page was opened for ("Pick a value"); vendor: a label to
// start with; onDone: after saving (else back to the monitor's page).
export async function pickValueDialog({ monitor, entry, sysObjectId = null, pickId = null, vendor = '', navigate, onDone = null }) {
  const base = entry.reading ?? (entry.key != null ? { source: 'item', key: entry.key } : { source: 'oid', oid: entry.oid });
  const isOid = base.source === 'oid';
  const [all, info, tagList] = await Promise.all([api('problems'), isOid ? lookupOid(base.oid) : null, api('tags').catch(() => [])]);
  const sessionTags = new Map(tagList.map((t) => [t.id, t.name]));
  const defs = all.filter((p) => p.kind === 'value');
  const watchState = (d) => {
    const x = d.coverage?.monitors.find((y) => y.monitorId === monitor.id);
    if (x) return x.state;
    return d.coverage?.waiting.includes(monitor.id) ? 'waiting' : 'outside';
  };
  const { kind } = kindOf(base);
  // a number is compared; text, an OID or a value map is picked from
  const listy = kind === 'text' || (kind === 'any' && (isOid || entry.names || !entry.numeric));
  const r = {
    ...freshReading(base.source, { ...base }),
    ...(listy ? { op: 'in', values: [], value: undefined } : {}),
    label: vendor,
    names: entry.names ?? undefined,
    units: entry.units || undefined,
    current: entry.value,
  };
  if (!listy && kind === 'any') Object.assign(r, { op: '>=', value: '', values: undefined });
  let target = defs.some((d) => d.id === pickId) ? pickId
    : defs.find((d) => watchState(d) === 'unknown' && d.config.readings.some((x) => x.source === base.source))?.id ?? 'new';
  // Which monitors: 'monitor' (only this one), 'tagged' (tagged like it),
  // 'any' (every one it fits), 'model' (SNMP devices of this model).
  const tagNames = monitor.tags.map((id) => sessionTags.get(id)).filter(Boolean);
  // a value from All data (a UPS's, say) is usually wanted for the others tagged alike
  let applies = !entry.reading && tagNames.length ? 'tagged' : 'monitor';
  const title = info?.name ?? entry.name ?? readingName(base);
  const draft = { name: '', severity: 'warning' };

  const testBox = h('div', { class: 'pick-test' });
  const paintTest = () => {
    const { test, mib, look } = readingTest(r, paintTest);
    fill(testBox, test, mib);
    look();
  };
  paintTest();

  const radio = (group, value, current, onPick, ...label) => h('label', { class: 'check pick-radio' },
    h('input', { type: 'radio', name: group, checked: current === value, onchange: () => onPick(value) }),
    h('span', null, label));
  const appliesBox = h('div', { class: 'pick-group' });
  const paintApplies = () => {
    const pick = (v) => { applies = v; paintApplies(); };
    const isNew = target === 'new';
    fill(appliesBox,
      radio('pick-applies', 'monitor', applies, pick, `Only ${monitor.name}`),
      isNew && tagNames.length ? radio('pick-applies', 'tagged', applies, pick, 'Monitors tagged like it',
        h('span', { class: 'muted small' }, ` · ${tagNames.join(', ')}`)) : null,
      radio('pick-applies', 'any', applies, pick, isNew ? 'Every monitor it can read' : 'Every monitor the definition watches',
        isNew ? null : h('span', { class: 'muted small' }, ' · readings are tried in order, and this one goes last')),
      sysObjectId ? radio('pick-applies', 'model', applies, pick, 'Only devices of this model',
        h('span', { class: 'muted small mono' }, ` · sysObjectID ${sysObjectId}`)) : null);
  };

  const NOTE = { unknown: "can't read this monitor yet", open: 'open on this monitor', ok: 'already reads this monitor', waiting: 'not checked yet', outside: `doesn't watch ${monitor.name} yet (adding this adds it)` };
  const targetBox = h('div', { class: 'pick-group' });
  const newBox = h('div', { class: 'pick-new' });
  let submit;
  const sevPick = h('div', { class: 'sev-pick', role: 'radiogroup', 'aria-label': 'Severity' });
  const paintSev = () => fill(sevPick, SEV_KEYS.map((k) => h('button', {
    type: 'button',
    role: 'radio',
    'aria-checked': String(draft.severity === k),
    class: `sev-opt sev-${k}${draft.severity === k ? ' on' : ''}`,
    onclick: () => { draft.severity = k; paintSev(); },
  }, SEVERITIES[k].label)));
  paintSev();
  const nameInput = h('input', { id: 'pick-name', placeholder: `e.g. ${title} on ${monitor.name}`, oninput: (e) => { draft.name = e.target.value; } });
  const paintTarget = () => {
    if (target !== 'new' && applies === 'tagged') applies = 'any';
    fill(targetBox,
      radio('pick-target', 'new', target, (v) => { target = v; paintTarget(); }, h('strong', null, 'A new problem definition')),
      defs.map((d) => radio('pick-target', d.id, target, (v) => { target = v; paintTarget(); },
        h('strong', null, d.name), ' ', sevBadge(d.severity),
        h('span', { class: `small ${watchState(d) === 'unknown' ? 'problem-unknown' : 'muted'}` }, ` · ${NOTE[watchState(d)]}`))));
    newBox.hidden = target !== 'new';
    if (submit) submit.textContent = target === 'new' ? 'Add definition' : 'Add reading';
    paintApplies();
  };

  const reading = () => {
    const out = { source: r.source, op: r.op };
    for (const k of ['oid', 'key', 'name', 'field']) if (r[k] != null && r[k] !== '') out[k] = r[k];
    if (r.label?.trim()) out.label = r.label.trim();
    if (LIST_OPS.has(r.op)) {
      if (!r.values.length) throw new Error(r.op.endsWith('contains') ? 'Give the text that means there is a problem' : 'Pick the values that mean there is a problem');
      out.values = r.values;
      if (r.names) out.names = r.names;
    } else {
      if (r.value === '' || r.value == null || !Number.isFinite(Number(r.value))) throw new Error('Give a number to compare with');
      out.value = Number(r.value);
    }
    if (applies === 'model') out.where = { sysObjectId };
    if (applies === 'monitor' && target !== 'new') out.where = { monitorIds: [monitor.id] };
    return out;
  };
  const scopeFor = () => (applies === 'monitor' ? { monitorIds: [monitor.id] }
    : applies === 'tagged' || applies === 'model' ? { tagIds: monitor.tags } : {});
  const finish = () => (onDone ? onDone() : navigate(`#/monitor/${monitor.id}`));

  const go = async () => {
    let add;
    try {
      add = reading();
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
    try {
      if (target === 'new') {
        const name = (draft.name.trim() || `${title} ${readingWhen(add)}`).slice(0, 80);
        await api('problems', { method: 'POST', body: { name, severity: draft.severity, config: { ...scopeFor(), readings: [add] } } });
        toast(`Added ${name}`, 'success');
      } else {
        const d = defs.find((x) => x.id === target);
        const config = { ...d.config, readings: [...d.config.readings, add] };
        // it didn't watch this monitor: now it does
        if (watchState(d) === 'outside') config.monitorIds = [...(d.config.monitorIds ?? []), monitor.id];
        await api(`problems/${d.id}`, { method: 'PUT', body: { config } });
        toast(`Added to ${d.name}`, 'success');
      }
      finish();
      return true;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  };
  // the full form, for scope by tag expression, more readings, checks in a row…
  const more = () => {
    let add;
    try {
      add = reading();
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ name: draft.name, severity: draft.severity, config: { ...scopeFor(), readings: [add] } }));
    } catch {
      // no session storage: start blank
    }
    navigate('#/settings/problems');
    return true;
  };

  fill(newBox,
    h('div', { class: 'field' }, h('label', { for: 'pick-name' }, 'Name'), nameInput),
    h('div', { class: 'field' }, h('label', null, 'Severity'), sevPick));
  const name = title;
  const body = h('div', { class: 'pick-body' },
    h('div', { class: 'pick-value' },
      h('div', null, h('strong', null, name ?? 'Unnamed value'), info?.module ? h('span', { class: 'muted small' }, ` · ${info.module}`) : null,
        h('span', { class: 'muted small' }, ` · ${monitor.name}`)),
      isOid || base.source === 'item' ? h('div', { class: 'mono small muted' }, isOid ? base.oid : base.key) : null,
      h('div', { class: 'small' }, 'Now: ', h('span', { class: 'mono' }, entry.text ?? String(entry.value ?? '—')),
        info?.enums ? h('span', { class: 'muted' }, ' (underlined below)') : null)),
    testBox,
    h('div', { class: 'field' }, h('label', null, 'Add it to'), targetBox),
    newBox,
    h('div', { class: 'field' }, h('label', null, 'For'), appliesBox),
    entry.reading ? null : h('div', { class: 'field' },
      h('label', { for: 'pick-label' }, 'Label'),
      h('input', { id: 'pick-label', value: r.label, placeholder: 'e.g. APC', oninput: (e) => { r.label = e.target.value; } })));
  paintTarget();
  modal('Use in a problem definition', body, [
    { label: 'More options…', kind: 'ghost', onClick: more },
    { label: target === 'new' ? 'Add definition' : 'Add reading', onClick: go },
  ]);
  submit = [...document.querySelectorAll('.modal-actions .btn.primary')].pop();
}
