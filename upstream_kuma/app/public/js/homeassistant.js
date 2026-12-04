// Home Assistant in the UI: the monitor form's instance and entity fields,
// and Settings → Sources' entity picker. (The Sources rows are sources.js.)
import { h, api, fill, toast, fmtAgo, fmtTime } from './util.js';
import { fmtUptime, fmtBytes, meter } from './snmp.js';
import { resourceToggle, resourcePanel } from './resources.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---- the monitor form ----------------------------------------------------------------

// Which Home Assistant (when there's more than one) and which entity, for an
// ha_entity monitor's config. A blank entity is Home Assistant itself.
export function haFields(draft, onName) {
  const c = draft.config;
  const box = h('div', { class: 'zbx-fields' }, h('p', { class: 'muted small' }, 'Loading Home Assistant…'));
  let servers = [];
  let entities = null;
  const entityBox = h('div', { class: 'field' });
  const loadEntities = () => {
    entities = null;
    paintEntity();
    const sid = servers.find((s) => s.id === c.server)?.id ?? servers[0]?.id;
    if (!sid) return;
    api(`homeassistant/servers/${sid}/entities`).then((r) => { entities = r.entities; paintEntity(); }).catch((err) => { entities = []; toast(err.message, 'error'); paintEntity(); });
  };
  const paintEntity = () => {
    const pick = (value) => {
      const v = value.trim();
      const hit = entities?.find((e) => e.id === v) ?? entities?.find((e) => e.name === v);
      c.entityId = hit ? hit.id : v;
      if (hit) onName?.(hit.name);
    };
    fill(entityBox,
      h('label', { for: 'f-ha-entity' }, 'Entity ID'),
      h('input', {
        id: 'f-ha-entity',
        value: c.entityId ?? '',
        list: 'f-ha-entities',
        autocomplete: 'off',
        spellcheck: false,
        placeholder: entities ? 'binary_sensor.nas_online' : 'Loading entities…',
        onchange: (e) => pick(e.target.value),
        oninput: (e) => pick(e.target.value),
      }),
      h('datalist', { id: 'f-ha-entities' }, (entities ?? []).map((e) => h('option', { value: e.id, label: e.name !== e.id ? e.name : null }))),
      h('small', null, 'Leave it blank to watch Home Assistant itself: up while its API answers. To add many entities at once, use Settings → Sources.'));
  };
  api('homeassistant').then((r) => {
    servers = r.servers;
    if (!servers.length) {
      fill(box, h('p', { class: 'banner' }, 'No Home Assistant is connected yet. ', h('a', { href: '#/settings/sources' }, 'Connect one in Settings → Sources'), ', then come back.'));
      return;
    }
    // stored by id; an old monitor (or a CSV) may name it, or leave it blank for the first
    const named = servers.find((s) => s.id === c.server) ?? servers.find((s) => s.name.toLowerCase() === String(c.server ?? '').toLowerCase());
    if (named) c.server = named.id;
    else if (servers.length > 1) c.server = servers[0].id;
    fill(box,
      servers.length > 1 ? h('div', { class: 'field' },
        h('label', { for: 'f-ha-server' }, 'Home Assistant'),
        h('select', { id: 'f-ha-server', onchange: (e) => { c.server = e.target.value; loadEntities(); } },
          servers.map((s) => h('option', { value: s.id, selected: s.id === c.server }, s.name)))) : null,
      entityBox);
    loadEntities();
  }).catch((err) => fill(box, h('p', { class: 'muted' }, err.message)));
  return box;
}

// ---- Settings → Sources: the entity picker ---------------------------------------------

const SHOWN_MAX = 300; // rows drawn at once; search for the rest

// Settings → Sources' picker for a Home Assistant (`server`), drawn in `box`:
// its entities to add as monitors. `changed()` reloads the page after an
// import; reload() asks Home Assistant again.
export function haEntityPicker(box, { state, navigate, server: sv, changed }) {
  let p = { data: null, error: null, loading: false, q: '', domain: '', hideAdded: true, picked: new Set(), parent: '', interval: 60 };

  async function reload() {
    p.loading = true;
    p.error = null;
    paint();
    try {
      p.data = await api(`homeassistant/servers/${sv.id}/entities`);
    } catch (err) {
      p.error = err.message;
    }
    p.loading = false;
    paint();
  }

  function paint() {
    if (!p.data && !p.loading && !p.error) return reload();
    if (p.loading && !p.data) return fill(box, h('p', { class: 'muted' }, 'Asking Home Assistant for its entities…'));
    if (p.error) return fill(box, h('p', { class: 'zbx-err' }, p.error));
    const data = p.data;
    const q = p.q.trim().toLowerCase();
    const list = data.entities.filter((e) => (!p.domain || e.domain === p.domain)
      && (!q || e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q))
      && (!p.hideAdded || !e.monitorIds.length));
    const shown = list.slice(0, SHOWN_MAX);
    const addable = shown.filter((e) => !e.monitorIds.length);
    for (const id of p.picked) if (!data.entities.some((e) => e.id === id && !e.monitorIds.length)) p.picked.delete(id);
    const allOn = addable.length > 0 && addable.every((e) => p.picked.has(e.id));
    const tableBox = h('div');
    const footBox = h('div');
    const toggle = (id, on) => {
      if (on) p.picked.add(id);
      else p.picked.delete(id);
      paintTable();
      paintFoot();
    };
    const paintTable = () => fill(tableBox, shown.length ? [
      h('div', { class: 'table-scroll zbx-hosts-scroll' }, h('table', { class: 'zbx-hosts' },
        h('thead', null, h('tr', null,
          h('th', null, h('input', { type: 'checkbox', 'aria-label': 'Pick every entity shown', checked: allOn, disabled: !addable.length, onchange: (e) => { for (const x of addable) e.target.checked ? p.picked.add(x.id) : p.picked.delete(x.id); paintTable(); paintFoot(); } })),
          h('th', null, 'Entity'), h('th', null, 'Domain'), h('th', null, 'State'))),
        h('tbody', null, shown.map((e) => {
          const added = e.monitorIds.length > 0;
          return h('tr', { class: `${p.picked.has(e.id) ? 'on' : ''}${added ? ' zbx-added' : ''}` },
            h('td', null, added ? null : h('input', { type: 'checkbox', 'aria-label': `Pick ${e.name}`, checked: p.picked.has(e.id), onchange: (ev) => toggle(e.id, ev.target.checked) })),
            h('td', null, h('div', null, e.name), e.name !== e.id ? h('div', { class: 'muted small mono' }, e.id) : null,
              added ? h('div', { class: 'small' }, 'Added: ', e.monitorIds.map((id, i) => [i ? ', ' : '', h('a', { href: `#/monitor/${id}` }, state.byId.get(id)?.name ?? `#${id}`)])) : null),
            h('td', { class: 'small' }, e.domain),
            h('td', { class: 'mono small' }, e.state));
        })))),
      list.length > shown.length ? h('p', { class: 'muted small' }, `Showing ${shown.length} of ${list.length}. Search or pick a domain to see the rest.`) : null,
    ] : h('p', { class: 'muted' }, data.entities.length ? 'No entity matches.' : 'This token sees no entities.'));

    const serverMon = data.serverMonitors[0];
    const parentChoices = [{ value: '', label: 'Nothing: top level' }];
    const others = state.monitors.filter((m) => m.id !== serverMon).sort((a, b) => a.name.localeCompare(b.name));
    const paintFoot = () => {
      const n = p.picked.size;
      fill(footBox, h('div', { class: 'zbx-add-opts' },
        h('div', { class: 'field' },
          h('label', { for: 'ha-parent' }, 'Put them under'),
          h('select', { id: 'ha-parent', onchange: (e) => { p.parent = e.target.value; } },
            parentChoices.map((o) => h('option', { value: o.value, selected: p.parent === o.value }, o.label)),
            others.length ? h('optgroup', { label: 'Another monitor' }, others.map((m) => h('option', { value: String(m.id), selected: p.parent === String(m.id) }, m.name))) : null),
          h('small', null, `${serverMon ? `${state.byId.get(serverMon)?.name ?? sv.name}, Home Assistant’s own monitor,` : `A monitor for ${sv.name} itself (made now)`} supplies them: if Home Assistant goes down, they show as Source down and its alert lists them, without blocking what you put under them.`)),
        h('div', { class: 'zbx-add-row' },
          h('label', { class: 'check' }, h('span', null, 'Read every'),
            h('input', { type: 'number', class: 'reading-num', min: 10, value: p.interval, 'aria-label': 'Check interval in seconds', oninput: (e) => { p.interval = Number(e.target.value) || 60; } }),
            h('span', null, 'seconds'))),
        h('p', { class: 'muted small' }, 'An entity is down while it’s unavailable or unknown. To count other states as down, set Expected state on its monitor.'),
        h('div', { class: 'form-actions' },
          h('button', {
            type: 'button',
            class: 'btn primary',
            disabled: !n,
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                const r = await api('homeassistant/import', {
                  method: 'POST',
                  body: {
                    server: sv.id,
                    entityIds: [...p.picked],
                    parentId: p.parent === '' ? null : Number(p.parent),
                    interval: p.interval,
                  },
                });
                toast(`Added ${plural(r.created.length, 'entity', 'entities')}${r.skipped.length ? ` (${r.skipped.length} already there)` : ''}`, 'success');
                p.picked = new Set();
                p.data = null;
                if (r.parentId) navigate(`#/?focus=${r.parentId}`);
                else changed();
              } catch (err) {
                toast(err.message, 'error');
                e.target.disabled = false;
              }
            },
          }, n ? `Add ${plural(n, 'entity', 'entities')}` : 'Pick entities to add'))));
    };
    paintTable();
    paintFoot();
    const already = data.entities.filter((e) => e.monitorIds.length).length;
    const counts = new Map();
    for (const e of data.entities) counts.set(e.domain, (counts.get(e.domain) ?? 0) + 1);
    fill(box,
      h('p', { class: 'muted small' }, `${plural(data.entities.length, 'entity', 'entities')} in ${sv.name}${already ? `, ${already} already shown here` : ''}. Each picked entity becomes a monitor you can move, link and tag like any other.`),
      h('div', { class: 'zbx-filters' },
        h('input', { type: 'search', class: 'ha-entity-search', value: p.q, placeholder: 'Search entities', 'aria-label': 'Search entities', oninput: (e) => { p.q = e.target.value; const pos = e.target.selectionStart; paint(); const el = box.querySelector('.ha-entity-search'); el.focus(); el.setSelectionRange(pos, pos); } }),
        h('select', { 'aria-label': 'Domain', onchange: (e) => { p.domain = e.target.value; paint(); } },
          h('option', { value: '' }, 'All domains'),
          data.domains.map((d) => h('option', { value: d, selected: p.domain === d }, `${d} (${counts.get(d)})`))),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: p.hideAdded, onchange: (e) => { p.hideAdded = e.target.checked; paint(); } }), h('span', null, 'Hide entities already added'))),
      tableBox,
      footBox);
  }

  paint();
  return { reload };
}

// ---- a Home Assistant instance's own monitor: the machine it runs on -------------------

// Its check's data (hostData() in src/checkers/homeassistant.js): {
// homeassistant: { facts, boot }, sensors (System Monitor), summary: { cpu,
// memory, disks, uptime }, core, notes }.
const isHost = (snap) => Boolean(snap?.data?.homeassistant);
const pct = (v) => `${Math.round(v * 10) / 10}%`;
const UPDATE_FACTS = ['Core update', 'OS update', 'Supervisor update'];
const HOST_FACTS = ['Version', 'Installation type', 'Operating system', 'Board', 'Architecture', 'Hostname', 'Kernel', 'Virtualization', 'Supervisor', 'Healthy', 'Supported', 'Python version', 'Time zone', 'Database', 'Database size'];
// the System Monitor sensors the Resources meters already show
const MAIN = /^(processor_use|memory_usage|disk_usage(_.*)?|last_boot|uptime)$/;
const sensorText = (x) => (x.value == null ? (x.dead ? 'unavailable' : '—')
  : `${typeof x.value === 'number' ? Math.round(x.value * 100) / 100 : x.value}${!x.unit ? '' : x.unit === '%' ? '%' : ` ${x.unit}`}`);
// "8 GiB" from 8192 (MiB), "116.7 GiB"
const size = (n, unit) => {
  const steps = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = steps.indexOf(unit);
  if (i < 0) return `${Math.round(n * 10) / 10} ${unit}`;
  while (n >= 1024 && i < steps.length - 1) {
    n /= 1024;
    i++;
  }
  return `${Math.round(n * 10) / 10} ${steps[i]}`;
};
const notesList = (notes) => (notes?.length ? h('ul', { class: 'snmp-notes' }, notes.map((n) => h('li', null, n))) : null);

// Lines for Flows' details panel.
export function haHostSummary(m, snap) {
  if (!isHost(snap)) return snap ? null : h('div', { class: 'snmp-summary' }, h('p', { class: 'muted small' }, 'Loading…'));
  const { facts } = snap.data.homeassistant;
  const s = snap.data.summary ?? {};
  const item = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));
  const bar = (v) => h('span', { class: 'snmp-inline' }, meter(v / 100), pct(v));
  const updates = UPDATE_FACTS.filter((k) => facts[k] && facts[k] !== 'no');
  return h('div', { class: 'snmp-summary' },
    h('h4', null, 'Host', h('span', { class: 'muted small' }, ` · ${fmtAgo(snap.at)}`)),
    h('dl', { class: 'snmp-facts' },
      facts['Installation type'] ? item('Install', facts['Installation type']) : null,
      s.cpu != null ? item('CPU', bar(s.cpu)) : null,
      s.memory != null ? item('Memory', bar(s.memory)) : null,
      (s.disks ?? []).map((x) => item(`Disk ${x.name}`, bar(x.value))),
      s.uptime != null ? item('Uptime', fmtUptime(s.uptime)) : null,
      updates.length ? item('Updates', h('span', { class: 'ha-update' }, updates.map((k) => `${k.replace(' update', '')} ${facts[k] === 'yes' ? '' : facts[k]}`.trim()).join(', '))) : null),
    notesList(snap.data.notes));
}

// The monitor page's Host and Resources cards. opts: { rerender }
export function haHostSections(m, snap, opts) {
  if (!isHost(snap)) {
    return h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', null, 'Host')),
      h('p', { class: 'muted' }, snap ? 'Nothing read yet: it is, with the next check.' : 'Loading…'));
  }
  const d = snap.data;
  const { facts } = d.homeassistant;
  const s = d.summary ?? {};
  const sensors = d.sensors ?? [];
  const sensor = (key) => sensors.find((x) => x.key === key && x.value != null);
  const fact = (label, value, wide = false) => (value == null || value === '' ? null
    : h('div', { class: `snmp-fact${wide ? ' wide' : ''}` }, h('dt', null, label), h('dd', null, value)));
  const updates = UPDATE_FACTS.filter((k) => facts[k] != null);
  const host = h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', null, 'Host'), h('span', { class: 'muted small' }, `read ${fmtAgo(snap.at)}`)),
    h('dl', { class: 'snmp-grid' },
      HOST_FACTS.map((k) => fact(k, facts[k])),
      d.homeassistant.boot ? fact('Started', h('span', { title: fmtTime(d.homeassistant.boot) }, `${fmtAgo(d.homeassistant.boot)}`)) : null,
      updates.length ? fact('Updates', h('span', { class: 'zbx-chips' }, updates.map((k) => h('span', { class: `chip box${facts[k] !== 'no' ? ' ha-update' : ''}` },
        `${k.replace(' update', '')}: ${facts[k] === 'no' ? 'up to date' : facts[k] === 'yes' ? 'update available' : `${facts[k]} available`}`))), true) : null),
    notesList(d.notes));

  // "of 7.8 GiB": System Monitor's use + free, when those are enabled too
  const of = (use, free, unit) => {
    const a = sensor(use);
    const b = sensor(free);
    if (!a || !b || typeof a.value !== 'number' || typeof b.value !== 'number') return null;
    return `of ${size(a.value + b.value, a.unit ?? unit)}`;
  };
  const res = [];
  if (s.cpu != null) res.push({ label: 'CPU', value: s.cpu });
  if (s.memory != null) res.push({ label: 'Memory', value: s.memory, detail: of('memory_use', 'memory_free', 'MiB') });
  for (const x of s.disks ?? []) res.push({ label: x.name, value: x.value, detail: x.name === '/' ? of('disk_use', 'disk_free', 'GiB') ?? 'used' : 'used' });
  if (d.core?.cpu != null) res.push({ label: 'Core CPU', value: d.core.cpu });
  if (d.core?.memory != null) res.push({ label: 'Core memory', value: d.core.memory, detail: d.core.usage ? `${fmtBytes(d.core.usage)}` : null });
  const others = sensors.filter((x) => !MAIN.test(x.key) && !/^(memory_use|memory_free|disk_use|disk_free)(_.*)?$/.test(x.key));
  const resources = h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', null, 'Resources'), s.uptime != null ? h('span', { class: 'muted small' }, `up ${fmtUptime(s.uptime)}`) : null),
    res.length ? h('div', { class: 'snmp-res-grid' }, res.map((x) => h('div', resourceToggle('snmp-res', m.id, x.label, opts.rerender),
      h('div', { class: 'snmp-res-head' }, h('span', null, x.label), h('span', { class: 'muted small' }, `${pct(x.value)}${x.detail ? ` ${x.detail}` : ''}`)),
      meter(x.value / 100)))) : h('p', { class: 'muted small' }, 'Nothing to show yet: see the notes above.'),
    others.length ? [
      h('h4', { class: 'ha-sm-head' }, 'More from System Monitor'),
      h('dl', { class: 'snmp-grid' }, others.map((x) => fact(x.name, h('span', { title: x.id }, sensorText(x))))),
    ] : null,
    h('p', { class: 'muted small' }, 'From Home Assistant’s System Monitor integration', d.core ? '; Core CPU and Core memory are Home Assistant’s own share, from its Supervisor' : '', '.'),
    resourcePanel(m.id));
  return [host, resources];
}
