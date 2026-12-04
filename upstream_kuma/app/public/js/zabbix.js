// Zabbix in the UI: Settings → Sources (servers, and picking hosts to show as
// monitors), the monitor form's fields for a zabbix monitor, and what its
// checks collected (GET api/monitors/:id/data: the host, its open problems,
// its items' latest values) on its page, its All data page and in Flows' details.
import { resourceToggle, resourcePanel } from './resources.js';
import { api, h, svg, fill, toast, confirmDialog, fmtAgo, fmtTime, session } from './util.js';
import { fmtBytes, fmtBps, fmtUptime, meter, snmpSnapshot, saveDisplay, definitionReads, definitionCell } from './snmp.js';
import { pickValueDialog } from './problems.js';

export const zabbixSnapshot = snmpSnapshot; // the same route and cache

const SEV_LABEL = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
const DOWN_LABEL = {
  none: 'no severity (off)',
  information: 'Information or worse',
  warning: 'Warning or worse',
  average: 'Average or worse',
  high: 'High or Disaster',
  disaster: 'Disaster only',
};
const DOWN_ORDER = ['none', 'disaster', 'high', 'average', 'warning', 'information'];
const AVAIL_LABEL = { up: 'Available', down: 'Unreachable', unknown: 'Unknown' };
const AVAIL_DOT = { up: 'up', down: 'down', unknown: 'paused' };

export const zbxSev = (n) => h('span', { class: `zbx-sev s${n}` }, SEV_LABEL[n] ?? n);

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---- values -----------------------------------------------------------------------

const SI = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'K']];
const num = (n) => {
  const a = Math.abs(n);
  if (a >= 100 || Number.isInteger(n)) return Math.round(n).toLocaleString();
  return String(Number(n.toFixed(a >= 10 ? 1 : a >= 1 ? 2 : 3)));
};

// An item's value as Zabbix would show it: { text, title? }.
export function itemText(i, v = i.value) {
  if (i.error) return { text: 'Not supported', title: i.error };
  if (v == null) return { text: '—' };
  const named = i.map?.[String(v)];
  if (named != null) return { text: named, title: String(v) };
  if (typeof v !== 'number') return { text: String(v) };
  const u = i.units ?? '';
  if (u === 'B') return { text: fmtBytes(v) };
  if (u === 'Bps') return { text: `${fmtBytes(v)}/s` };
  if (u === 'bps') return { text: fmtBps(v) };
  if (u === 'uptime' || (u === 's' && /uptime/i.test(i.key))) return { text: fmtUptime(v) };
  if (u === 'unixtime') return { text: v ? fmtTime(v * 1000) : '—' };
  if (u === 's') return { text: Math.abs(v) < 1 && v ? `${num(v * 1000)} ms` : `${num(v)} s` };
  if (u === '%') return { text: `${num(v)}%` };
  const unit = u.replace(/^!/, '');
  if (unit && !u.startsWith('!') && Math.abs(v) >= 1000) {
    const [d, p] = SI.find(([x]) => Math.abs(v) >= x);
    return { text: `${num(v / d)} ${p}${unit}` };
  }
  return { text: unit ? `${num(v)} ${unit}` : num(v) };
}

const numeric = (i) => i.type === 0 || i.type === 3;
const stale = (at, interval) => at && Date.now() - at > (interval * 2 + 30) * 1000;
const zbxLink = (d, path, text, title) => (d.zabbix?.url
  ? h('a', { class: 'snmp-ext', href: `${d.zabbix.url}${path}`, target: '_blank', rel: 'noopener noreferrer', title }, text, ' ↗')
  : null);
const hostLink = (d) => zbxLink(d, `zabbix.php?action=problem.view&hostids%5B%5D=${encodeURIComponent(d.host.id)}&filter_set=1`, 'Open in Zabbix', 'This host’s problems in Zabbix');

function reach(host) {
  const states = host.interfaces.filter((i) => i.main).map((i) => i.available);
  if (host.active) states.push(host.active);
  return states.includes('up') ? 'up' : states.includes('down') ? 'down' : 'unknown';
}

// Open problems, worst first; suppressed ones (maintenance) last.
const sorted = (problems) => [...problems].sort((a, b) => Number(a.suppressed) - Number(b.suppressed) || b.severity - a.severity || b.since - a.since);

function problemRows(list, d, { limit = Infinity } = {}) {
  return sorted(list).slice(0, limit).map((p) => h('div', { class: `zbx-problem${p.suppressed ? ' suppressed' : ''}` },
    zbxSev(p.severity),
    h('span', { class: 'zbx-problem-name', title: p.name }, p.name, p.opdata ? h('span', { class: 'muted' }, ` · ${p.opdata}`) : null),
    h('span', { class: 'zbx-problem-meta muted small', title: p.since ? fmtTime(p.since) : null },
      p.suppressed ? 'suppressed · ' : '', p.acknowledged ? '✓ ' : '', p.since ? fmtAgo(p.since).replace(' ago', '') : '')));
}

// ---- Flows details panel ------------------------------------------------------------

export function zabbixSummary(m, snap) {
  const d = snap?.data;
  if (snap?.display?.zabbixServer) return null; // the server itself
  if (!d?.host) return h('div', { class: 'snmp-summary' }, h('p', { class: 'muted small' }, snap ? 'No Zabbix data yet.' : 'Loading Zabbix data…'));
  const s = d.summary ?? {};
  const r = reach(d.host);
  const item = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));
  const pct = (v) => h('span', { class: 'snmp-inline' }, meter(v / 100), `${Math.round(v)}%`);
  return h('div', { class: 'snmp-summary' },
    h('h4', null, 'Zabbix', h('span', { class: `muted small${stale(snap.at, m.interval) ? ' snmp-stale' : ''}` }, ` · ${fmtAgo(snap.at)}`)),
    h('dl', { class: 'snmp-facts' },
      item('Host', d.host.host),
      item('Reachable', h('span', { class: 'snmp-inline' }, h('span', { class: `dot ${AVAIL_DOT[r]}` }), AVAIL_LABEL[r])),
      s.cpu != null ? item('CPU', pct(s.cpu)) : null,
      s.memory != null ? item('Memory', pct(s.memory)) : null,
      s.disks?.length ? item(`Disk ${s.disks[0].name}`, pct(s.disks[0].value)) : null,
      s.uptime != null ? item('Uptime', fmtUptime(s.uptime)) : null),
    d.problems.length ? h('div', { class: 'zbx-summary-problems' },
      h('h5', null, `Problems in Zabbix (${d.problems.length})`),
      problemRows(d.problems, d, { limit: 4 })) : null);
}

// ---- the monitor page ---------------------------------------------------------------

// opts: { rerender, itemsHref, watch (what problem definitions read here) }
export function zabbixSections(m, snap, opts) {
  const d = snap?.data;
  const head = (title, left = [], right = []) => h('div', { class: 'card-head snmp-head' }, h('h2', null, title), left, h('span', { class: 'snmp-head-right' }, right));
  if (snap?.display?.zabbixServer) {
    return h('section', { class: 'card' }, head('Zabbix server'),
      h('p', { class: 'muted' }, 'This monitor is the Zabbix server itself: up while its API answers and accepts the token. Put the hosts it monitors under it, so they wait for it instead of all going down when it does.'));
  }
  if (!d?.host) {
    return h('section', { class: 'card' }, head('Zabbix host'),
      h('p', { class: 'muted' }, snap ? 'No data yet. It is read from Zabbix with every check.' : 'Loading…'));
  }
  const host = d.host;
  const s = d.summary ?? {};
  const r = reach(host);
  const old = stale(snap.at, m.interval);
  const fact = (label, value, cls = '') => (value == null || value === '' ? null
    : h('div', { class: `snmp-fact${cls === 'wide' ? ' wide' : ''}` }, h('dt', null, label), h('dd', null, value)));
  const hostCard = h('section', { class: 'card' },
    head('Zabbix host',
      [h('span', { class: `muted small${old ? ' snmp-stale' : ''}` }, `${old ? 'last ' : ''}read ${fmtAgo(snap.at)}`)],
      [hostLink(d)]),
    h('dl', { class: 'snmp-grid' },
      fact('Host name', host.host, ''),
      fact('Visible name', host.name !== host.host ? host.name : null),
      fact('Server', `${d.zabbix?.server || '—'}${d.zabbix?.version ? ` · Zabbix ${d.zabbix.version}` : ''}`),
      fact('Reachable', h('span', { class: 'snmp-inline' }, h('span', { class: `dot ${AVAIL_DOT[r]}` }), AVAIL_LABEL[r])),
      host.maintenance ? fact('Maintenance', 'In maintenance: its problems are suppressed') : null,
      !host.monitored ? fact('Status', 'Disabled in Zabbix') : null,
      fact('Host groups', host.groups.length ? h('span', { class: 'zbx-chips' }, host.groups.map((g) => h('span', { class: 'chip box' }, g))) : null, 'wide'),
      fact('Zabbix tags', host.tags.length ? h('span', { class: 'zbx-chips' }, host.tags.map((t) => h('span', { class: 'chip box' }, t.value ? `${t.tag}: ${t.value}` : t.tag))) : null, 'wide')),
    host.interfaces.length ? h('div', { class: 'table-scroll' }, h('table', { class: 'snmp-ifs zbx-ifs' },
      h('thead', null, h('tr', null, h('th', null, 'Interface'), h('th', null, 'Address'), h('th', null, 'State'))),
      h('tbody', null, [
        ...host.interfaces.map((i) => h('tr', null,
          h('td', null, i.type === 'snmp' ? 'SNMP' : i.type === 'ipmi' ? 'IPMI' : i.type === 'jmx' ? 'JMX' : 'Agent', i.main ? null : h('span', { class: 'muted small' }, ' · not main')),
          h('td', { class: 'mono' }, `${i.address}${i.port ? `:${i.port}` : ''}`),
          h('td', null, h('div', { class: 'snmp-inline' }, h('span', { class: `dot ${AVAIL_DOT[i.available]}` }), AVAIL_LABEL[i.available]),
            i.error ? h('div', { class: 'muted small zbx-if-error' }, i.error) : null))),
        host.active ? h('tr', null, h('td', null, 'Active agent'), h('td', { class: 'muted' }, 'sends to Zabbix'),
          h('td', null, h('div', { class: 'snmp-inline' }, h('span', { class: `dot ${AVAIL_DOT[host.active]}` }), AVAIL_LABEL[host.active]))) : null,
      ]))) : null);

  const problemsCard = h('section', { class: 'card' },
    head('Problems in Zabbix', [h('span', { class: 'muted small' }, d.problems.length ? plural(d.problems.length, 'open problem') : 'none open')]),
    d.problems.length ? h('div', { class: 'zbx-problems' }, problemRows(d.problems, d))
      : h('p', { class: 'muted small' }, 'Zabbix has no open problems for this host.'),
    h('p', { class: 'muted small' }, downText(d.down, true)));

  const res = [];
  if (s.cpu != null) res.push({ label: 'CPU', value: s.cpu });
  if (s.memory != null) res.push({ label: 'Memory', value: s.memory });
  for (const x of s.disks ?? []) res.push({ label: x.name, value: x.value, detail: 'used' });
  const resources = res.length || s.uptime != null || s.ping != null ? h('section', { class: 'card' },
    head('Resources', [h('span', { class: 'muted small' }, [s.uptime != null ? `up ${fmtUptime(s.uptime)}` : null, s.ping != null ? `ping ${num(s.ping)} ms` : null].filter(Boolean).join(' · '))]),
    res.length ? h('div', { class: 'snmp-res-grid' }, res.map((x) => h('div', resourceToggle('snmp-res', m.id, x.label, opts.rerender),
      h('div', { class: 'snmp-res-head' }, h('span', null, x.label), h('span', { class: 'muted small' }, `${num(x.value)}%${x.detail ? ` ${x.detail}` : ''}`)),
      meter(x.value / 100)))) : null,
    resourcePanel(m.id)) : null;

  // Values: items pinned with + Page (All data), and items problem
  // definitions read on this host. Always shown: it's where All data opens.
  const byKey = new Map(d.items.map((i) => [i.key, i]));
  const pinned = (snap.display?.items ?? []).map((k) => ({ key: k, item: byKey.get(k) }));
  const read = definitionReads(opts.watch, 'item', (r) => r.key).filter((x) => !(snap.display?.items ?? []).includes(x.ref));
  const unpin = (k) => saveDisplay(m.id, { items: (snap.display?.items ?? []).filter((x) => x !== k) }, opts.rerender);
  const valueCell = (i) => (i ? itemText(i).text : h('span', { class: 'muted' }, 'not on this host any more'));
  const allData = h('a', { class: 'btn small', href: opts.itemsHref, title: 'Every item Zabbix collects for this host, with its latest value' }, `All data (${d.items.length})`);
  const values = h('section', { class: 'card' },
    head('Values', [], [allData]),
    pinned.length || read.length ? h('div', { class: 'table-scroll' }, h('table', { class: 'snmp-values' }, h('tbody', null,
      pinned.map(({ key, item }) => h('tr', null,
        h('td', null, item?.name ?? key),
        h('td', { class: 'snmp-value' }, valueCell(item)),
        h('td', { class: 'mono muted small' }, key),
        h('td', { class: 'snmp-row-ctls admin-only' }, h('button', { class: 'snmp-ctl', title: 'Take it off this page', onclick: () => unpin(key) }, 'Remove')))),
      read.map((x) => h('tr', { class: 'value-read' },
        h('td', null, definitionCell(x)),
        h('td', { class: 'snmp-value' }, byKey.has(x.ref) ? itemText(byKey.get(x.ref)).text : x.value),
        h('td', { class: 'mono muted small' }, x.ref),
        h('td', { class: 'admin-only' }))))))
      : h('p', { class: 'muted small' }, session.admin ? 'Nothing pinned here yet. Open All data and use + Page on an item to show it here.' : 'Every item Zabbix collects for this host is under All data.'));

  return [hostCard, problemsCard, values, resources];
}

// A server's down rule (normalizeDown() in src/zabbix.js) in words: "Down
// while it has a problem tagged scope:availability, or when Zabbix can't
// reach it." `host`: about one host ("this server's rule" pointer).
export function downText(rule, host = false) {
  if (!rule) return host ? 'When it counts as down is set on its Zabbix server, in Settings → Sources.' : '';
  const sev = rule.severity ?? 'none';
  const names = rule.names ?? [];
  const quoted = names.map((n) => `“${n}”`);
  const parts = [
    rule.tag ? `while it has a problem tagged ${rule.tag}` : null,
    !names.length ? null : `while it has a problem named ${names.length <= 3 ? (quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}` : quoted[0]) : `${quoted.slice(0, 2).join(', ')} or one of ${names.length - 2} more names`}`,
    rule.interfaces ? 'when Zabbix can’t reach its interfaces' : null,
    sev === 'none' ? null : `while it has ${sev === 'disaster' ? 'a Disaster problem' : sev === 'high' ? 'a High or Disaster problem' : `a problem of ${SEV_LABEL[['', 'information', 'warning', 'average'].indexOf(sev)]} or worse`}`,
  ].filter(Boolean);
  const text = parts.length ? `${host ? 'Down' : 'A host is down'} ${parts.join(', or ')}.` : `${host ? 'Never down' : 'A host is never down'} because of what Zabbix finds (only when Upstream Kuma can’t read it).`;
  return host ? `${text} (Its Zabbix server’s rule, set in Settings → Sources.)` : text;
}

// ---- items ----------------------------------------------------------------------------

// The All data page (#/monitor/:id/items): every item, grouped by its component
// tag, searchable; a number opens its history, and + Problem (admins) makes
// it a reading of a problem definition. UI state survives the poll's redraws.
const itemsUi = { id: null, q: '', open: new Set(), chart: null, range: 24, drawn: '' };

const groupOf = (i) => {
  const c = (i.tags ?? []).find((t) => t.startsWith('component:'));
  return c ? c.slice(10) : '';
};
const groupLabel = (g) => (g ? g[0].toUpperCase() + g.slice(1) : 'Other');

// Polls call it again; it redraws only when there is a newer snapshot (or
// `force`, after a click).
export function renderZabbixItems(main, m, { pick = null, navigate, force = false }) {
  if (itemsUi.id !== m.id) Object.assign(itemsUi, { id: m.id, q: '', open: new Set(), chart: null, drawn: '' });
  const rerender = () => renderZabbixItems(main, m, { pick, navigate, force: true });
  const snap = zabbixSnapshot(m.id, m.lastCheck, rerender);
  const d = snap?.data;
  const key = `${snap?.at}:${pick}:${Boolean(snap)}`;
  if (!force && itemsUi.drawn === key && main.querySelector('.zbx-items-page')) return;
  itemsUi.drawn = key;
  const keepFocus = main.contains(document.activeElement) && document.activeElement.matches('.zbx-search') ? document.activeElement : null;
  const sel = keepFocus ? [keepFocus.selectionStart, keepFocus.selectionEnd] : null;
  const back = h('a', { class: 'muted small', href: `#/monitor/${m.id}` }, `← ${m.name}`);
  if (!d?.items) {
    fill(main, h('div', { class: `stack zbx-items-page${pick ? ' picking' : ''}` }, back, h('h1', null, 'All Zabbix data'),
      h('p', { class: 'muted' }, snap ? 'No data yet. It is read from Zabbix with every check.' : 'Loading…')));
    return;
  }
  const q = itemsUi.q.trim().toLowerCase();
  const match = (i) => !q || i.name.toLowerCase().includes(q) || i.key.toLowerCase().includes(q) || groupOf(i).includes(q);
  const shown = d.items.filter(match);
  const groups = new Map();
  for (const i of shown) {
    const g = groupOf(i);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(i);
  }
  const order = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));

  const usePick = (i) => pickValueDialog({
    monitor: m,
    entry: { key: i.key, name: i.name, value: i.value, text: itemText(i).text, names: i.map, numeric: numeric(i), units: i.units },
    pickId: pick,
    navigate,
  });
  // + Page: pin an item to the host's page (its Values card)
  const pinnedKeys = snap.display?.items ?? [];
  const togglePage = (i) => saveDisplay(m.id, { items: pinnedKeys.includes(i.key) ? pinnedKeys.filter((k) => k !== i.key) : [...pinnedKeys, i.key] }, rerender);
  const row = (i) => {
    const v = itemText(i);
    const onPage = pinnedKeys.includes(i.key);
    const open = itemsUi.chart === i.id;
    const canChart = numeric(i) && !i.error;
    return [h('tr', { class: `zbx-item${open ? ' open' : ''}${i.error ? ' zbx-unsupported' : ''}` },
      h('td', null,
        canChart ? h('button', {
          type: 'button',
          class: 'linkish zbx-item-name',
          'aria-expanded': String(open),
          title: 'Show its history',
          onclick: () => { itemsUi.chart = open ? null : i.id; rerender(); },
        }, h('span', { class: 'zbx-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'), i.name) : h('span', { class: 'zbx-item-name' }, h('span', { class: 'zbx-caret' }), i.name),
        h('div', { class: 'mono muted small zbx-key', title: i.description || null }, i.key)),
      h('td', { class: 'zbx-value', title: v.title ?? null }, v.text),
      h('td', { class: 'muted small nowrap', title: i.clock ? fmtTime(i.clock) : null }, i.clock ? fmtAgo(i.clock) : 'never'),
      h('td', { class: 'num admin-only zbx-item-ctls' }, pick ? null : h('button', {
        type: 'button',
        class: `btn small zbx-pick zbx-page${onPage ? ' on' : ' ghost'}`,
        'aria-pressed': String(onPage),
        title: onPage ? 'Take it off the host’s page' : 'Show it on the host’s page, under Values',
        onclick: () => togglePage(i),
      }, onPage ? '✓ Page' : '+ Page'), i.error ? null : h('button', {
        type: 'button',
        class: `btn small zbx-pick${pick ? ' primary' : ' ghost'}`,
        title: 'Use this value in a problem definition',
        onclick: () => usePick(i),
      }, '+ Problem'))),
    open ? h('tr', { class: 'zbx-chart-row' }, h('td', { colspan: 4 }, itemChart(m, i, rerender))) : null];
  };
  const table = (list) => h('div', { class: 'table-scroll' }, h('table', { class: 'zbx-items' }, h('tbody', null, list.map(row))));

  const search = h('input', {
    class: 'zbx-search',
    type: 'search',
    value: itemsUi.q,
    placeholder: 'Search names and keys',
    'aria-label': 'Search items',
    oninput: (e) => { itemsUi.q = e.target.value; rerender(); },
  });
  const pickNote = pick ? h('div', { class: 'banner zbx-pick-note' }, 'Pick the value the problem definition should read: ', h('strong', null, '+ Problem'), ' on its row.') : null;
  fill(main, h('div', { class: 'stack zbx-items-page' },
    back,
    h('div', { class: 'page-head' }, h('h1', null, 'All Zabbix data'),
      h('p', { class: 'muted' }, `${plural(d.items.length, 'item')} Zabbix collects for ${d.host.host}, with their latest values (read ${fmtAgo(snap.at)}). Open a number to see its history.${session.admin ? ' + Page shows an item on the host’s page, + Problem uses it in a problem definition.' : ''}`)),
    pickNote,
    h('section', { class: 'card' },
      h('div', { class: 'zbx-items-tools' }, search, hostLink(d),
        h('span', { class: 'muted small' }, q ? `${shown.length} of ${d.items.length}` : `${groups.size} group${groups.size === 1 ? '' : 's'}`)),
      !shown.length ? h('p', { class: 'muted' }, 'Nothing matches.')
        : q ? table(shown.slice(0, 500))
          : order.map((g) => {
            const list = groups.get(g);
            const open = itemsUi.open.has(g) || groups.size === 1 || list.some((i) => i.id === itemsUi.chart);
            return h('div', { class: 'zbx-group' },
              h('button', {
                type: 'button',
                class: 'zbx-group-head',
                'aria-expanded': String(open),
                onclick: () => { if (open) itemsUi.open.delete(g); else itemsUi.open.add(g); if (open && list.some((i) => i.id === itemsUi.chart)) itemsUi.chart = null; rerender(); },
              }, h('span', { class: 'zbx-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'), groupLabel(g), h('span', { class: 'muted small' }, ` ${list.length}`)),
              open ? table(list) : null);
          }))));
  if (keepFocus) {
    const el = main.querySelector('.zbx-search');
    el.focus();
    el.setSelectionRange(...sel);
  }
}

// ---- an item's history -------------------------------------------------------------------

const RANGES = [[1, '1h'], [24, '24h'], [168, '7d'], [720, '30d']];
const charts = new Map(); // `${monitor}:${item}:${hours}` -> { at, el }

// Kept for a minute, so redraws of the page reuse it.
function itemChart(m, item, rerender) {
  const hours = itemsUi.range;
  const key = `${m.id}:${item.id}:${hours}`;
  const cached = charts.get(key);
  if (cached && Date.now() - cached.at < 60000) return cached.el;
  const box = h('div', { class: 'zbx-chart' });
  const plot = h('div', { class: 'zbx-plot' }, h('p', { class: 'muted small' }, 'Loading…'));
  const tabs = h('div', { class: 'tabs chart-tabs', role: 'group', 'aria-label': 'Show the last' }, RANGES.map(([hrs, label]) => h('button', {
    type: 'button',
    class: `tab${hrs === hours ? ' on' : ''}`,
    'aria-pressed': String(hrs === hours),
    onclick: () => { itemsUi.range = hrs; rerender(); },
  }, label)));
  fill(box, tabs, plot);
  charts.set(key, { at: Date.now(), el: box });
  const to = Date.now();
  api(`monitors/${m.id}/zabbix/history?item=${encodeURIComponent(item.id)}&from=${to - hours * 3600000}&to=${to}`)
    .then((res) => requestAnimationFrame(() => drawChart(plot, item, res, hours)))
    .catch((err) => fill(plot, h('p', { class: 'muted small' }, err.message)));
  return box;
}

function niceTicks(lo, hi, n = 4) {
  if (lo === hi) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((x) => x * mag).find((x) => x >= raw);
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 0.001; v += step) ticks.push(Number(v.toPrecision(12)));
  if (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

function drawChart(plot, item, res, hours) {
  const pts = res.points.filter((p) => Number.isFinite(p[1]));
  if (!pts.length) return fill(plot, h('p', { class: 'muted small' }, `No history in the last ${hours < 24 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours / 24} days`}${res.trend ? ' (Zabbix keeps hourly trends for long ranges)' : ''}.`));
  const W = Math.max(280, plot.clientWidth || 600);
  const H = 180;
  const M = { t: 10, r: 12, b: 24, l: 64 };
  const to = Date.now();
  const from = to - hours * 3600000;
  const lo = Math.min(...pts.map((p) => (res.trend ? p[2] : p[1])));
  const hi = Math.max(...pts.map((p) => (res.trend ? p[3] : p[1])));
  const ticks = niceTicks(Math.min(lo, item.units === '%' ? 0 : lo), hi);
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const x = (t) => M.l + ((t - from) / (to - from)) * (W - M.l - M.r);
  const y = (v) => H - M.b - ((v - y0) / (y1 - y0 || 1)) * (H - M.t - M.b);
  const fmt = (v) => itemText({ ...item, map: null, error: null }, v).text;
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const band = res.trend
    ? `${pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[3]).toFixed(1)}`).join('')}${[...pts].reverse().map((p) => `L${x(p[0]).toFixed(1)},${y(p[2]).toFixed(1)}`).join('')}Z`
    : null;
  const timeFmt = new Intl.DateTimeFormat([], hours <= 24 ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  const xt = (W < 480 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((f) => from + f * (to - from));
  const hover = svg('g', { class: 'zbx-hover', visibility: 'hidden' },
    svg('line', { y1: M.t, y2: H - M.b }),
    svg('circle', { r: 4 }));
  const tip = h('div', { class: 'zbx-tip', hidden: true });
  const chart = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'zbx-svg', role: 'img', 'aria-label': `${item.name}, last ${hours}h` },
    ticks.map((v) => svg('g', { class: 'zbx-grid' },
      svg('line', { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v) }),
      svg('text', { x: M.l - 6, y: y(v) + 4, 'text-anchor': 'end' }, fmt(v)))),
    xt.map((t, i) => svg('text', { class: 'zbx-xlabel', x: x(t), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === xt.length - 1 ? 'end' : 'middle' }, timeFmt.format(t))),
    band ? svg('path', { class: 'zbx-band', d: band }) : null,
    svg('path', { class: 'zbx-line', d: line }),
    hover);
  const wrap = h('div', { class: 'zbx-plot-wrap' }, chart, tip);
  chart.addEventListener('pointermove', (e) => {
    const r = chart.getBoundingClientRect();
    const px = e.clientX - r.left;
    const t = from + ((px - M.l) / (W - M.l - M.r)) * (to - from);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    const cx = x(best[0]);
    const cy = y(best[1]);
    hover.setAttribute('visibility', 'visible');
    hover.querySelector('line').setAttribute('x1', cx);
    hover.querySelector('line').setAttribute('x2', cx);
    hover.querySelector('circle').setAttribute('cx', cx);
    hover.querySelector('circle').setAttribute('cy', cy);
    tip.hidden = false;
    fill(tip, h('strong', null, fmt(best[1])), res.trend ? h('span', { class: 'muted' }, ` (${fmt(best[2])} – ${fmt(best[3])})`) : null, h('div', { class: 'muted' }, fmtTime(best[0])));
    tip.style.left = `${Math.min(Math.max(cx, 70), W - 70)}px`;
  });
  chart.addEventListener('pointerleave', () => {
    hover.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  });
  fill(plot, wrap, res.trend ? h('p', { class: 'muted small' }, 'Hourly averages, with the lowest and highest of each hour shaded.') : null);
}

// ---- the monitor form ------------------------------------------------------------------

// Server, host and when it counts as down, for a zabbix monitor's config.
export function zabbixFields(draft, onName) {
  const c = draft.config;
  const box = h('div', { class: 'zbx-fields' }, h('p', { class: 'muted small' }, 'Loading Zabbix servers…'));
  let servers = [];
  let hosts = null;
  const hostBox = h('div', { class: 'field' });
  const loadHosts = () => {
    hosts = null;
    paintHost();
    const sid = servers.find((s) => s.id === c.server)?.id;
    if (!sid) return;
    api(`zabbix/servers/${sid}/hosts`).then((r) => { hosts = r.hosts; paintHost(); }).catch((err) => { hosts = []; toast(err.message, 'error'); paintHost(); });
  };
  const paintHost = () => {
    const current = c.host ?? '';
    const pickHost = (value) => {
      const v = value.trim();
      const hit = hosts?.find((x) => x.host === v) ?? hosts?.find((x) => x.name === v);
      if (hit) {
        c.host = hit.host;
        c.hostId = hit.id;
        onName?.(hit.name);
      } else {
        c.host = v;
        delete c.hostId;
      }
    };
    fill(hostBox,
      h('label', { for: 'f-zbx-host' }, 'Host'),
      h('input', {
        id: 'f-zbx-host',
        value: current,
        list: 'f-zbx-hosts',
        autocomplete: 'off',
        spellcheck: false,
        placeholder: hosts ? 'Start typing a host name' : 'Loading hosts…',
        onchange: (e) => pickHost(e.target.value),
        oninput: (e) => pickHost(e.target.value),
      }),
      h('datalist', { id: 'f-zbx-hosts' }, (hosts ?? []).map((x) => h('option', { value: x.host, label: x.name !== x.host ? x.name : null }))),
      h('small', null, 'Its host name in Zabbix (not the visible name). Leave it blank to watch the Zabbix server itself: up while its API answers. To add many hosts at once, use Settings → Sources.'));
  };
  api('zabbix').then((r) => {
    servers = r.servers;
    if (!servers.length) {
      fill(box, h('p', { class: 'banner' }, 'No Zabbix server is set up yet. ', h('a', { href: '#/settings/sources' }, 'Add one in Settings → Sources'), ', then come back.'));
      return;
    }
    if (!servers.some((s) => s.id === c.server)) c.server = (servers.find((s) => s.name.toLowerCase() === String(c.server ?? '').toLowerCase()) ?? servers[0]).id;
    // when a host counts as down: its server's rule
    const ruleBox = h('p', { class: 'help' });
    const paintRule = () => {
      const sv = servers.find((s) => s.id === c.server);
      fill(ruleBox, downText(sv?.down), ' ', h('a', { href: '#/settings/sources' }, `${sv?.name ?? 'Its server'}’s rule`), ', for all its hosts.');
    };
    fill(box,
      servers.length > 1 ? h('div', { class: 'field' },
        h('label', { for: 'f-zbx-server' }, 'Zabbix server'),
        h('select', { id: 'f-zbx-server', onchange: (e) => { c.server = e.target.value; delete c.hostId; c.host = ''; paintRule(); loadHosts(); } },
          servers.map((s) => h('option', { value: s.id, selected: s.id === c.server }, s.name)))) : null,
      hostBox,
      ruleBox);
    paintRule();
    loadHosts();
  }).catch((err) => fill(box, h('p', { class: 'muted' }, err.message)));
  return box;
}

// ---- Settings → Sources -----------------------------------------------------------------

const DOWN_DEFAULT = { tag: 'scope:availability', names: [], interfaces: true, severity: 'none' };
const NAME_EXAMPLE = 'Unavailable by ICMP ping';

export function zabbixServerForm(s, { first = false, onSaved, onCancel }) {
  const d = { name: s?.name ?? (first ? 'Zabbix' : ''), url: s?.url ?? '', token: '', ignoreTls: Boolean(s?.ignoreTls), down: { ...DOWN_DEFAULT, ...s?.down } };
  const down = d.down;
  const tagOn = h('input', { type: 'checkbox', checked: Boolean(down.tag), onchange: (e) => { down.tag = e.target.checked ? tagInput.value.trim() || DOWN_DEFAULT.tag : ''; tagInput.disabled = !e.target.checked; if (e.target.checked) tagInput.value = down.tag; } });
  const tagInput = h('input', { class: 'zbx-tag-input', value: down.tag || DOWN_DEFAULT.tag, disabled: !down.tag, spellcheck: false, 'aria-label': 'Problem tag', oninput: (e) => { down.tag = e.target.value.trim(); } });
  down.names = [...(down.names ?? [])];
  const namesOf = (text) => text.split('\n').map((x) => x.trim()).filter(Boolean);
  const namesOn = h('input', { type: 'checkbox', checked: down.names.length > 0, onchange: (e) => {
    namesInput.disabled = !e.target.checked;
    if (e.target.checked && !namesOf(namesInput.value).length) namesInput.value = NAME_EXAMPLE;
    down.names = e.target.checked ? namesOf(namesInput.value) : [];
    if (e.target.checked) namesInput.focus();
  } });
  const namesInput = h('textarea', { class: 'zbx-names-input', rows: 3, disabled: !down.names.length, spellcheck: false, placeholder: NAME_EXAMPLE, 'aria-label': 'Problem names, one per line', oninput: (e) => { down.names = namesOf(e.target.value); } });
  namesInput.value = down.names.join('\n');
  const downBox = h('fieldset', { class: 'zbx-down' },
    h('legend', null, 'A host is down'),
    h('label', { class: 'check' }, tagOn, h('span', null, 'while it has an open problem tagged'), tagInput),
    h('small', null, 'Zabbix’s own templates tag the triggers that mean a host is gone (Unavailable by ICMP ping, Zabbix agent is not available, No SNMP data collection) with scope:availability, but some interface problems carry it too. A tag name alone (scope) matches any value.'),
    h('label', { class: 'check' }, namesOn, h('span', null, 'while it has an open problem named')),
    h('div', { class: 'zbx-names-field' }, namesInput),
    h('small', null, 'One name per line, as Zabbix shows it on the host’s page; not case-sensitive, and * stands for anything (Interface *: Link down). Untick the tag above to go by these names alone.'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: down.interfaces, onchange: (e) => { down.interfaces = e.target.checked; } }), h('span', null, 'when Zabbix can’t reach its interfaces')),
    h('small', null, 'Only hosts Zabbix polls (passive agent, SNMP, IPMI or JMX interfaces) can be unreachable; one checked by an active agent or by ping alone shows Unknown and never counts.'),
    h('div', { class: 'zbx-sev-field' }, h('span', null, 'while it has an open problem of'),
      h('select', { 'aria-label': 'Problem severity', onchange: (e) => { down.severity = e.target.value; } }, DOWN_ORDER.map((k) => h('option', { value: k, selected: down.severity === k }, DOWN_LABEL[k])))),
    h('small', null, 'For every host of this server. Problems Zabbix suppresses (maintenance) never count, and every problem still shows on its host’s page.'));
  const result = h('div', { class: 'zbx-test-result' });
  const text = (key, label, help, attrs = {}) => h('div', { class: 'field' },
    h('label', { for: `zbx-${key}` }, label),
    h('input', { id: `zbx-${key}`, value: d[key], autocomplete: 'off', spellcheck: false, oninput: (e) => { d[key] = e.target.value; }, ...attrs }),
    help ? h('small', null, help) : null);
  const body = () => {
    const b = { ...d };
    if (!b.token) delete b.token;
    return b;
  };
  const test = async () => {
    fill(result, h('span', { class: 'muted small' }, 'Connecting…'));
    try {
      const r = await api('zabbix/test', { method: 'POST', body: { ...body(), id: s?.id } });
      fill(result, h('span', { class: 'zbx-ok small' }, `✓ Zabbix ${r.version}, ${plural(r.hosts, 'host')} visible to this token`));
    } catch (err) {
      fill(result, h('span', { class: 'zbx-err small' }, err.message));
    }
  };
  return h('form', {
    class: 'zbx-server-form',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const r = await api(s ? `zabbix/servers/${s.id}` : 'zabbix/servers', { method: s ? 'PUT' : 'POST', body: body() });
        toast(r.test ? `Saved. Zabbix ${r.test.version}, ${plural(r.test.hosts, 'host')}` : 'Saved', 'success');
        onSaved(r, !s);
      } catch (err) {
        toast(err.message, 'error');
      }
    },
  },
  h('div', { class: 'form-grid' },
    text('name', 'Name', 'How Upstream Kuma calls it (and CSV files name it).', { placeholder: 'Zabbix' }),
    text('url', 'Address', 'Where the Zabbix frontend opens, e.g. https://zabbix.example.com/ (or the full …/api_jsonrpc.php).', { placeholder: 'https://zabbix.example.com/' }),
    text('token', 'API token', s?.hasToken ? 'Saved. Leave blank to keep it.' : 'In Zabbix: User settings → API tokens → Create API token. The user only needs to read the hosts you want here.', { type: 'password', placeholder: s?.hasToken ? '••••••••' : '' })),
  h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.ignoreTls, onchange: (e) => { d.ignoreTls = e.target.checked; } }), h('span', null, 'Ignore certificate errors (a self-signed certificate)')),
  downBox,
  result,
  h('div', { class: 'form-actions' },
    h('button', { type: 'button', class: 'btn ghost', onclick: onCancel }, 'Cancel'),
    h('button', { type: 'button', class: 'btn', onclick: test }, 'Test connection'),
    h('button', { type: 'submit', class: 'btn primary' }, s ? 'Save' : 'Add server')));
}

// Settings → Sources' picker for a Zabbix server (`server`), drawn in `box`:
// its hosts to add as monitors. `changed()` reloads the page after an
// import; reload() asks Zabbix again.
export function zabbixHostPicker(box, { state, navigate, server: sv, changed }) {
  const addBox = box;
  let picker = { server: sv.id, data: null, error: null, loading: false, q: '', group: '', hideAdded: true, picked: new Set(), parent: '', groupTags: true, interval: 60 };
  const load = changed;

  async function loadHosts() {
    picker.loading = true;
    picker.error = null;
    paintPicker();
    try {
      picker.data = await api(`zabbix/servers/${picker.server}/hosts`);
    } catch (err) {
      picker.error = err.message;
    }
    picker.loading = false;
    paintPicker();
  }

  function paintPicker() {
    if (!picker.data && !picker.loading && !picker.error) {
      loadHosts();
      return;
    }
    if (picker.loading && !picker.data) return fill(addBox, h('p', { class: 'muted' }, 'Asking Zabbix for its hosts…'));
    if (picker.error) return fill(addBox, h('p', { class: 'zbx-err' }, picker.error));
    const data = picker.data;
    const groupName = new Map(data.groups.map((g) => [g.id, g.name]));
    const q = picker.q.trim().toLowerCase();
    const list = data.hosts.filter((x) => (!picker.group || x.groupIds.includes(picker.group))
      && (!q || x.name.toLowerCase().includes(q) || x.host.toLowerCase().includes(q) || x.address.toLowerCase().includes(q))
      && (!picker.hideAdded || !x.monitorIds.length));
    const addable = list.filter((x) => !x.monitorIds.length);
    for (const id of picker.picked) if (!data.hosts.some((x) => x.id === id && !x.monitorIds.length)) picker.picked.delete(id);
    const allOn = addable.length > 0 && addable.every((x) => picker.picked.has(x.id));
    const tableBox = h('div');
    const footBox = h('div');
    const paintTable = () => fill(tableBox, list.length ? h('div', { class: 'table-scroll zbx-hosts-scroll' }, h('table', { class: 'zbx-hosts' },
      h('thead', null, h('tr', null,
        h('th', null, h('input', { type: 'checkbox', 'aria-label': 'Pick every host shown', checked: allOn, disabled: !addable.length, onchange: (e) => { for (const x of addable) e.target.checked ? picker.picked.add(x.id) : picker.picked.delete(x.id); paintTable(); paintFoot(); } })),
        h('th', null, 'Host'), h('th', null, 'Groups'), h('th', null, 'Address'), h('th', null, 'Reachable'))),
      h('tbody', null, list.map((x) => {
        const added = x.monitorIds.length > 0;
        return h('tr', { class: `${picker.picked.has(x.id) ? 'on' : ''}${added ? ' zbx-added' : ''}${x.monitored ? '' : ' zbx-disabled'}` },
          h('td', null, added ? null : h('input', { type: 'checkbox', 'aria-label': `Pick ${x.name}`, checked: picker.picked.has(x.id), onchange: (e) => { e.target.checked ? picker.picked.add(x.id) : picker.picked.delete(x.id); paintTable(); paintFoot(); } })),
          h('td', null, h('div', null, x.name), x.name !== x.host ? h('div', { class: 'muted small mono' }, x.host) : null,
            added ? h('div', { class: 'small' }, 'Added: ', x.monitorIds.map((id, i) => [i ? ', ' : '', h('a', { href: `#/monitor/${id}` }, state.byId.get(id)?.name ?? `#${id}`)])) : null,
            x.monitored ? null : h('div', { class: 'muted small' }, 'Disabled in Zabbix')),
          h('td', { class: 'small' }, x.groupIds.map((g) => groupName.get(g)).filter(Boolean).join(', ')),
          h('td', { class: 'mono small' }, x.address),
          h('td', null, h('span', { class: 'snmp-inline' }, h('span', { class: `dot ${AVAIL_DOT[x.available]}` }), AVAIL_LABEL[x.available])));
      })))) : h('p', { class: 'muted' }, data.hosts.length ? 'No host matches.' : 'This token sees no hosts.'));

    // Under what: nothing, or any monitor but the server's own (which
    // supplies them instead; it's made now if there is none).
    const serverMon = data.serverMonitors[0];
    const parentChoices = [{ value: '', label: 'Nothing: top level' }];
    const others = state.monitors.filter((mm) => mm.id !== serverMon).sort((a, b) => a.name.localeCompare(b.name));
    const paintFoot = () => {
      const n = picker.picked.size;
      fill(footBox, h('div', { class: 'zbx-add-opts' },
        h('div', { class: 'field' },
          h('label', { for: 'zbx-parent' }, 'Put them under'),
          h('select', { id: 'zbx-parent', onchange: (e) => { picker.parent = e.target.value; } },
            parentChoices.map((o) => h('option', { value: o.value, selected: picker.parent === o.value }, o.label)),
            others.length ? h('optgroup', { label: 'Another monitor' }, others.map((mm) => h('option', { value: String(mm.id), selected: picker.parent === String(mm.id) }, mm.name))) : null),
          h('small', null, `${serverMon ? `${state.byId.get(serverMon)?.name ?? sv.name}, the server’s own monitor,` : `A monitor for ${sv.name} itself (made now)`} supplies them: if Zabbix goes down, they show as Source down and its alert lists them, without blocking what you put under them. Put them under what they depend on, or move them there afterwards.`)),
        h('p', { class: 'muted small' }, downText(sv.down), ' This is ', sv.name, '’s rule for all its hosts; change it with Edit on the server above.'),
        h('div', { class: 'zbx-add-row' },
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: picker.groupTags, onchange: (e) => { picker.groupTags = e.target.checked; } }), h('span', null, 'Tag them with their host groups')),
          h('label', { class: 'check' }, h('span', null, 'Read every'),
            h('input', { type: 'number', class: 'reading-num', min: 10, value: picker.interval, 'aria-label': 'Check interval in seconds', oninput: (e) => { picker.interval = Number(e.target.value) || 60; } }),
            h('span', null, 'seconds'))),
        h('div', { class: 'form-actions' },
          h('button', {
            type: 'button',
            class: 'btn primary',
            disabled: !n,
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                const r = await api('zabbix/import', {
                  method: 'POST',
                  body: {
                    server: sv.id,
                    hostIds: [...picker.picked],
                    parentId: picker.parent === '' ? null : Number(picker.parent),
                    groupTags: picker.groupTags,
                    interval: picker.interval,
                  },
                });
                toast(`Added ${plural(r.created.length, 'host')}${r.skipped.length ? ` (${r.skipped.length} already there)` : ''}`, 'success');
                picker.picked = new Set();
                picker.data = null;
                if (r.parentId) navigate(`#/?focus=${r.parentId}`);
                else load();
              } catch (err) {
                toast(err.message, 'error');
                e.target.disabled = false;
              }
            },
          }, n ? `Add ${plural(n, 'host')}` : 'Pick hosts to add'))));
    };
    paintTable();
    paintFoot();
    const already = data.hosts.filter((x) => x.monitorIds.length).length;
    fill(addBox,
      h('p', { class: 'muted small' }, `${plural(data.hosts.length, 'host')} in Zabbix ${data.version}${already ? `, ${already} already shown here` : ''}. Each picked host becomes a monitor you can move, link and tag like any other.`),
      h('div', { class: 'zbx-filters' },
        h('input', { type: 'search', class: 'zbx-host-search', value: picker.q, placeholder: 'Search hosts', 'aria-label': 'Search hosts', oninput: (e) => { picker.q = e.target.value; const pos = e.target.selectionStart; paintPicker(); const el = addBox.querySelector('.zbx-host-search'); el.focus(); el.setSelectionRange(pos, pos); } }),
        h('select', { 'aria-label': 'Host group', onchange: (e) => { picker.group = e.target.value; paintPicker(); } },
          h('option', { value: '' }, 'All host groups'),
          data.groups.map((g) => h('option', { value: g.id, selected: picker.group === g.id }, g.name))),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: picker.hideAdded, onchange: (e) => { picker.hideAdded = e.target.checked; paintPicker(); } }), h('span', null, 'Hide hosts already added'))),
      tableBox,
      footBox);
  }

  paintPicker();
  return { reload: loadHosts };
}
