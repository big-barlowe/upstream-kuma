import { api, h, svg, toast, modal, confirmDialog, storage, store, STATUS_LABEL, statusText, BEAT_STATUS, TYPE_LABEL, fmtTime, fmtAgo, fmtFor, fmtPct, fmtMs, fill, session } from './util.js';
import { FlowView, lineage, SOURCE, sourceMark } from './flow.js';
import { iconEl, actionIcon, blobMark } from './icons.js';
import { heartbeatBar, zoomableChart } from './chart.js';
import { renderMonitorForm, iconChooser, field, TYPE_FIELDS } from './forms.js';
import { renderNotifications } from './notifications.js';
import { tagPill, colorPicker, newTagDialog, matchIcon, matchToggle, tagExprEditor, TAG_MATCH, tagIconView } from './tags.js';
import { parseTagExpr, exprName } from './filter.js';
import { snmpSnapshot, snmpSummary, snmpSections, renderSnmpBrowser, mibLibraryCard } from './snmp.js';
import { historySection } from './history.js';
import { zabbixSnapshot, zabbixSummary, zabbixSections, renderZabbixItems } from './zabbix.js';
import { httpSummary, httpSections } from './http.js';
import { haHostSummary, haHostSections } from './homeassistant.js';
import { renderSources } from './sources.js';
import { monitorSeverity, unresolvedTable, sevBadge, SEVERITIES, readingsCard, pickValueDialog, renderProblemDefinitions } from './problems.js';
import { renderUsers, renderAccount } from './users.js';
import { renderActions, refreshActions } from './actions.js';

const POLL_MS = 3000;
const $ = (sel) => document.querySelector(sel);

const state = { version: 0, monitors: [], byId: new Map(), tags: [], tagById: new Map(), loaded: false };
const ui = {
  editMode: false,
  statusFilter: null, // a stat tile on Flows: only monitors in that status (one at a time)
  search: '',
  collapsed: new Set(storage('collapsed', [])),
  flatList: storage('flatList', false), // list: alphabetical, without the hierarchy (the valve)
  route: null,
  chartHours: storage('chartHours', 24),
  drag: null,
  focus: null, // Flows diagram: monitor whose upstream/downstream is shown
  info: null,  // Flows diagram: monitor whose details panel is open
  tagFilter: new Set(storage('tagFilter', [])), // tag ids
  tagMatch: storage('tagMatch', 'any'), // 'any' of the filter's tags (union) or 'all' of them (intersection)
  tagExpr: storage('tagExpr', ''), // advanced filter (filter.js); replaces the pills while set
  exprOpen: false,                 // where the advanced filter's editor is open: 'side', 'falls' or false
  fallsFilter: false,              // the filter panel under the Flows title is open
  // Monitors picked for tagging or moving, in Flows or the monitor list.
  selected: new Set(),
  selFrom: new Map(), // id -> the parent of the list row it was picked under
  selectMode: false,  // Flows diagram: clicks select instead of focusing
  tagDownstream: false, // selection bar: also tag everything below; unticked for each new selection
  flowView: {},       // Flows diagram zoom and position, kept across visits
  popout: null,       // 'side' or 'falls': popped out to fill the window
  fallsHeight: storage('fallsHeight', null), // dragged height of the Flows map; null = automatic
  fallsLayout: storage('fallsLayout', 'rings'), // 'rings' (default) or 'tree'
  snmpAllIfs: false,               // SNMP interfaces: list disabled ones and loopbacks too
  snmpEdit: false,                 // SNMP sections in customize mode (hide items, pick the card)
};

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const children = (m) => m.children.map((c) => state.byId.get(c)).filter(Boolean).sort(byName);

const tagsOf = (m) => m.tags.map((t) => state.tagById.get(t)).filter(Boolean);

// With a tag filter: the monitors carrying any (or all) of the tags
// (`match`), plus everything above them (`show`) so the hierarchy still
// reads. null = no filter.
// The advanced filter may name monitor types too (`type:snmp`).
const FILTER_TYPES = Object.keys(TYPE_LABEL);
const filterExpr = (text) => parseTagExpr(text, state.tags, { types: FILTER_TYPES });

// What the list, Flows and Recent events show: the tag filter (pills or an
// expression) and the status filter (a stat tile on Flows), both if set.
function filterView() {
  let tagHit = null;
  if (ui.tagExpr) {
    const expr = filterExpr(ui.tagExpr);
    // a broken expression (e.g. a tag was renamed) filters nothing
    if (expr?.test) tagHit = (m) => expr.test(m.tags, m.type);
  } else if (ui.tagFilter.size) {
    const wanted = [...ui.tagFilter];
    tagHit = ui.tagMatch === 'all' ? (m) => wanted.every((t) => m.tags.includes(t)) : (m) => m.tags.some((t) => ui.tagFilter.has(t));
  }
  const st = ui.statusFilter;
  if (!tagHit && !st) return null;
  // groups, like the counts, aren't counted by status (they show as context)
  const hit = (m) => (!st || (m.type !== 'group' && m.status === st)) && (!tagHit || tagHit(m));
  const match = new Set(state.monitors.filter(hit).map((m) => m.id));
  const show = new Set(match);
  const queue = [...match];
  while (queue.length) {
    for (const p of state.byId.get(queue.shift())?.parents ?? []) {
      if (!show.has(p)) {
        show.add(p);
        queue.push(p);
      }
    }
  }
  return { match, show };
}

const filterTagsOn = () => Boolean(ui.tagExpr || ui.tagFilter.size);

// One status at a time; the same one again clears it.
function setStatusFilter(status) {
  ui.statusFilter = ui.statusFilter === status ? null : status;
  selectionChanged();
  renderSummary(); // the phone's counts show it too
}

function setTagFilter(ids, match = ui.tagMatch) {
  ui.tagFilter = new Set(ids);
  ui.tagMatch = match;
  store('tagFilter', [...ui.tagFilter]);
  store('tagMatch', match);
  setTagExpr('');
}

// The advanced filter. Setting one clears the pills, and vice versa.
function setTagExpr(text) {
  ui.tagExpr = text.trim();
  ui.exprOpen = false;
  store('tagExpr', ui.tagExpr);
  if (ui.tagExpr) {
    ui.tagFilter = new Set();
    store('tagFilter', []);
  }
  selectionChanged();
}

// The pills' filter written as an expression, to start the editor from.
function pillsExpr() {
  const names = state.tags.filter((t) => ui.tagFilter.has(t.id)).map((t) => exprName(t.name));
  return names.join(ui.tagMatch === 'all' ? ' & ' : ' | ');
}

// ---- selection --------------------------------------------------------------

// Shared by Flows and the monitor list. Only monitors that exist and
// pass the tag filter stay selected, so nothing hidden gets tagged or moved.
function pruneSelection() {
  const vis = filterView();
  for (const id of ui.selected) if (!state.byId.has(id) || (vis && !vis.show.has(id))) ui.selected.delete(id);
  for (const id of ui.selFrom.keys()) if (!ui.selected.has(id)) ui.selFrom.delete(id);
  if (!ui.selected.size) ui.tagDownstream = false;
}

function selectionChanged() {
  pruneSelection();
  renderTree();
  if (ui.route?.name === 'dashboard') renderDashboard(true);
}

// Selecting is for tagging and moving, so viewers don't.
function setSelection(ids) {
  ui.selected = new Set(session.admin ? ids : []);
  selectionChanged();
}

// `from` is the parent of the list row it was picked under (undefined from
// Flows, where a monitor isn't under one particular parent).
function toggleSelected(id, from) {
  if (!session.admin) return;
  if (ui.selected.has(id)) ui.selected.delete(id);
  else {
    ui.selected.add(id);
    if (from === undefined) ui.selFrom.delete(id);
    else ui.selFrom.set(id, from);
  }
  selectionChanged();
}

function descendantsOf(id) {
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    for (const c of state.byId.get(queue.shift())?.children ?? []) {
      if (!seen.has(c)) {
        seen.add(c);
        queue.push(c);
      }
    }
  }
  return seen;
}

function ancestorsOf(id) {
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    for (const p of state.byId.get(queue.shift())?.parents ?? []) {
      if (!seen.has(p)) {
        seen.add(p);
        queue.push(p);
      }
    }
  }
  return seen;
}

// ---- data -----------------------------------------------------------------

let pollTimer;
async function poll() {
  clearTimeout(pollTimer);
  try {
    const s = await api(`state?v=${state.version}`);
    $('#conn').hidden = true;
    if (!s.unchanged) {
      state.version = s.version;
      state.monitors = s.monitors;
      state.byId = new Map(s.monitors.map((m) => [m.id, m]));
      state.tags = s.tags ?? [];
      state.tagById = new Map(state.tags.map((t) => [t.id, t]));
      // Open problems: monitors down and value problems (problems.js).
      state.problems = s.problems ?? [];
      state.open = s.open ?? [];
      const pname = new Map(state.problems.map((p) => [p.id, p]));
      for (const m of state.monitors) {
        m.sev = monitorSeverity(m, state.open);
        m.issues = state.open.filter((x) => x.monitorId === m.id && pname.get(x.problemId)?.kind !== 'down')
          .map((x) => ({ name: pname.get(x.problemId)?.name ?? 'Problem', severity: x.severity, value: x.value }));
      }
      const known = [...ui.tagFilter].filter((t) => state.tagById.has(t));
      if (known.length !== ui.tagFilter.size) {
        ui.tagFilter = new Set(known);
        store('tagFilter', known);
      }
      state.loaded = true;
      pruneSelection();
      onState();
    }
  } catch {
    $('#conn').hidden = false;
  }
  pollTimer = setTimeout(poll, POLL_MS);
}

function refresh() {
  state.version = 0;
  return poll();
}

function onState() {
  renderSummary();
  if (!ui.drag) renderTree(); // re-rendering mid-drag would cancel the drag
  const r = ui.route;
  if (r?.name === 'dashboard') renderDashboard(true);
  if (r?.name === 'monitor') renderDetail(r.id, true);
  if (r?.name === 'alerts') {
    paintUnresolved?.(state);
    refreshAlerts?.();
  }
  if (r?.name === 'actions') refreshActions();
  // opened by a link before the monitors had loaded
  if (r?.name === 'snmp' && !$('#main .snmp-browser') && state.byId.has(r.id)) renderSnmpBrowser($('#main'), state.byId.get(r.id), { pick: r.pick, navigate: go });
  if (r?.name === 'items' && state.byId.has(r.id)) renderZabbixItems($('#main'), state.byId.get(r.id), { pick: r.pick, navigate: go });
}

// ---- header summary -------------------------------------------------------

function counts() {
  const c = { up: 0, down: 0, pending: 0, blocked: 0, paused: 0 };
  for (const m of state.monitors) if (m.type !== 'group') c[m.status]++;
  return c;
}

function renderSummary() {
  const c = counts();
  const el = $('#summary');
  const tone = c.down ? 'down' : c.pending ? 'pending' : 'up';
  const text = c.down
    ? `${c.down} down${c.blocked ? ` · ${c.blocked} blocked` : ''}`
    : c.pending ? `${c.pending} pending` : state.monitors.length ? 'All flowing' : 'No monitors yet';
  // A link to Alerts (what's down and what was sent), with an arrow saying so.
  const linked = state.monitors.length > 0;
  fill(el, h('span', { class: `dot ${tone}` }), text, linked ? actionIcon('go-to', 14) : null);
  el.className = `summary ${tone}${linked ? ' go' : ''}`;
  if (linked) {
    el.href = '#/alerts';
    el.title = 'Open Alerts';
  } else {
    el.removeAttribute('href');
    el.removeAttribute('title');
  }
  // Phones: the counts across the top, and unresolved problems on Alerts.
  // filters too, as on Flows (which they open)
  fill($('#phone-stats'), [['up', 'Up'], ['down', 'Down'], ['blocked', 'Blocked'], ['pending', 'Pending']].map(([k, label]) =>
    h('button', {
      type: 'button',
      class: `pstat ${k}${c[k] ? ' some' : ''}${ui.statusFilter === k ? ' on' : ''}`,
      'aria-pressed': String(ui.statusFilter === k),
      disabled: !c[k] && ui.statusFilter !== k,
      onclick: () => {
        setStatusFilter(k);
        if (ui.route?.name !== 'dashboard') go('#/');
      },
    },
      h('b', null, c[k]),
      h('span', null, h('span', { class: `dot ${k}` }), label))));
  const open = state.open?.length ?? 0;
  const badge = $('#tab-alerts .tab-badge');
  badge.hidden = !open;
  badge.textContent = open > 99 ? '99+' : String(open);
  document.title = c.down ? `(${c.down}) Upstream Kuma` : 'Upstream Kuma';
}

// ---- sidebar tree -----------------------------------------------------------

let treeView = null; // filterView() for the current tree render

function renderTree() {
  const vis = filterView();
  treeView = vis;
  drawTreeTools();
  // With hundreds of monitors, rebuilding every row on each poll froze the
  // page for a moment every few seconds. When nothing that shapes the rows
  // changed, only the rows whose status, heartbeats or highlight changed are
  // touched.
  const key = listKey(vis);
  const links = rowHref(0);
  if (key === listShown.key && listShown.rows.length && $('#tree').contains(listShown.rows[0].el)) {
    // the rows stay, but where they lead depends on the page
    if (links !== listShown.links) {
      listShown.links = links;
      for (const r of listShown.rows) r.el.querySelector('.row-main')?.setAttribute('href', rowHref(r.id));
    }
    return refreshRows();
  }
  listShown = { key, links, rows: [], branches: [] };
  drawTree(vis);
  beatsNeed = null;
  fitBeats();
  watchBranches();
}

// The rows drawn last (each with what it showed), and what they were drawn from.
let listShown = { key: '', rows: [], branches: [] };

function listKey(vis) {
  const parts = [ui.search.trim().toLowerCase(), ui.flatList, ui.editMode, [...ui.collapsed].sort().join(','),
    vis ? `${[...vis.show].join(',')}/${[...vis.match].join(',')}` : ''];
  for (const m of state.monitors) {
    parts.push(`${m.id}:${m.name}:${m.target}:${m.type}:${m.parents.join(',')}:${m.children.length}:${JSON.stringify(m.icon)}:${m.tags.join(',')}:${m.sev && m.sev !== 'info' ? m.sev : ''}`);
  }
  return parts.join('|');
}

// Where a row leads: on a monitor's page (or its All data), that monitor's
// page; anywhere else Flows, tracing it with its details open.
const rowHref = (id) => (['monitor', 'snmp', 'items'].includes(ui.route?.name) ? `#/monitor/${id}` : `#/?focus=${id}&info=${id}`);

function rowState(m) {
  const active = ['monitor', 'snmp', 'items'].includes(ui.route?.name) ? ui.route.id === m.id : ui.route?.name === 'dashboard' && ui.info === m.id;
  return `${m.status}|${m.beats.at(-1)?.[0]}|${m.uptime24}|${active}|${ui.selected.has(m.id)}|${treeView && !treeView.match.has(m.id)}|${m.issues?.map((i) => i.value).join()}`;
}

// The list's uptime: tenths, rounded down (99.96% is not 100%), so the
// column stays narrow and every row's heartbeats line up. The row's tooltip
// has the exact figure.
function listPct(v) {
  if (v == null) return '';
  if (v >= 1) return '100%';
  if (v <= 0) return '0%';
  return `${(Math.floor(v * 1000) / 10).toFixed(1)}%`;
}

function refreshRows() {
  for (const r of listShown.rows) {
    const m = state.byId.get(r.id);
    if (!m) continue;
    const now = rowState(m);
    if (now === r.state) continue;
    r.state = now;
    const active = now.split('|')[3] === 'true';
    r.el.className = `row ${m.status}${active ? ' active' : ''}${ui.selected.has(m.id) ? ' selected' : ''}${treeView && !treeView.match.has(m.id) ? ' context' : ''}`;
    for (const d of r.el.querySelectorAll('.dot')) {
      d.className = `dot ${m.status}${d.classList.contains('meta-dot') ? ' meta-dot' : ''}`;
      d.title = statusText(m);
    }
    r.el.querySelector('.beats')?.replaceWith(heartbeatBar(m.beats, 10, { compact: true }));
    const pct = r.el.querySelector('.pct');
    if (pct) pct.textContent = listPct(m.uptime24);
    const meta = r.el.querySelector('.row-meta');
    if (meta && m.type !== 'group') meta.title = m.uptime24 == null ? '' : `Uptime (24h): ${fmtPct(m.uptime24)}`;
    const sev = r.el.querySelector('.sev-mark');
    if (sev) sev.title = sevMark(m)?.title ?? '';
  }
  for (const b of listShown.branches) {
    const m = state.byId.get(b.id);
    const cls = m && streamClass(m);
    if (!cls || cls === b.cls) continue;
    b.el.classList.replace(b.cls, cls);
    b.cls = cls;
  }
}

// The list's streams only flow where you can see them: with hundreds of
// monitors, the branches scrolled out of view animating cost a repaint of
// the list every frame. (No root: the window, clipped by the list's scroll.)
const branchSeen = new IntersectionObserver((entries) => {
  for (const e of entries) e.target.classList.toggle('unseen', !e.isIntersecting);
}, { rootMargin: '100px' });
function watchBranches() {
  branchSeen.disconnect();
  for (const b of $('#tree').querySelectorAll('.branch:not(.root)')) branchSeen.observe(b);
}

// At full size the heartbeats come with the uptime %. Narrower, the %
// slides in behind the bar and fades, then the bar narrows smoothly: its beats get thinner,
// then the oldest drop one at a time, down to BEATS.min; then it's a status
// dot, which stays at the right edge while names give way (an ellipsis).
// One width for every row, so they line up: what the widest row leaves.
const BEATS = { w: 72, gap: 2, beat: 3, min: 3, slots: 10 };
// What the widest row needs besides its heartbeats, and with the full bar and
// %: measured when the rows change (null = measure again), so a width change
// (each step of dragging the list's edge) only compares numbers. Measuring
// lays out every row, thousands with monitors under each of their parents.
let beatsNeed = null;
function fitBeats() {
  const tree = $('#tree');
  const width = tree?.clientWidth;
  if (!width) return;
  beatsNeed ??= measureBeats(tree);
  if (!beatsNeed) return;
  const room = width - beatsNeed.base; // for the heartbeats (and the %)
  const fit = (w) => Math.min(BEATS.slots, Math.floor((w + BEATS.gap) / (BEATS.beat + BEATS.gap)));
  // Past the full bar, the % opens up beside it a pixel at a time: anchored
  // right and clipped on the left, it slides out from behind the bar as the
  // bar moves over, fading in.
  const pctRoom = beatsNeed.full - BEATS.w;
  const reveal = Math.max(0, Math.min(pctRoom, Math.floor(room - BEATS.w)));
  const w = Math.min(BEATS.w, Math.floor(room));
  const mode = room >= BEATS.w ? 'full' : fit(w) >= BEATS.min ? 'bar' : 'dot';
  const n = mode === 'dot' ? 0 : fit(w);
  if (tree.dataset.beats !== mode) tree.dataset.beats = mode;
  if (tree.dataset.n !== String(n)) tree.dataset.n = n;
  const t = pctRoom ? reveal / pctRoom : 1;
  tree.style.setProperty('--beats-w', `${w}px`);
  tree.style.setProperty('--pct-w', `${reveal}px`);
  tree.style.setProperty('--pct-o', (t * t * (3 - 2 * t)).toFixed(3)); // smoothstep
}

// Every row laid out at its natural width (.measuring turns off
// content-visibility and the names' ellipsis), without heartbeats and with
// the full bar and %.
function measureBeats(tree) {
  const root = tree.querySelector('.branch.root');
  if (!root) return null;
  const cs = getComputedStyle(tree);
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const was = tree.dataset.beats;
  // at their natural sizes, not as the last fit left them
  const vars = ['--beats-w', '--pct-w', '--pct-o'].map((v) => [v, tree.style.getPropertyValue(v)]);
  for (const [v] of vars) tree.style.removeProperty(v);
  tree.classList.add('measuring');
  const widest = (mode) => {
    tree.dataset.beats = mode;
    return Math.ceil(root.getBoundingClientRect().width + pad);
  };
  const base = widest('none');
  const full = widest('full') - base;
  tree.classList.remove('measuring');
  for (const [v, value] of vars) if (value) tree.style.setProperty(v, value);
  tree.dataset.beats = was ?? 'full';
  return { base, full };
}
document.fonts?.ready.then(() => {
  beatsNeed = null;
  fitBeats();
});

function drawTreeTools() {
  renderTagFilter();
  // the status filter (set on Flows) narrows the list too: say so
  const sf = $('#status-filter');
  sf.hidden = !ui.statusFilter;
  fill(sf, ui.statusFilter ? h('span', { class: 'status-chip' },
    h('span', { class: `dot ${ui.statusFilter}` }), `Only ${STATUS_LABEL[ui.statusFilter].toLowerCase()}`,
    h('button', { type: 'button', class: 'chip-x', 'aria-label': 'Show every status', title: 'Show every status', onclick: () => setStatusFilter(ui.statusFilter) }, '×')) : null);
  renderTreeSelect();
  $('#tree-tools').classList.toggle('editing', ui.editMode);
  $('#edit-toggle').textContent = ui.editMode ? 'Done' : 'Edit';
  $('#edit-toggle').setAttribute('aria-pressed', String(ui.editMode));
  $('#edit-hint').hidden = !ui.editMode;
  const valve = $('#flow-toggle');
  valve.setAttribute('aria-pressed', String(!ui.flatList));
  valve.title = ui.flatList ? 'Flat list: open the valve to show the hierarchy' : 'Hierarchy: close the valve for a flat, alphabetical list';
}

function drawTree(vis) {
  const host = $('#tree');
  const q = ui.search.trim().toLowerCase();

  if (!state.monitors.length) {
    fill(host, h('div', { class: 'tree-empty' },
      h('p', null, session.admin ? 'Nothing is flowing yet.' : 'No monitors to show you yet. An admin picks what your account sees.'),
      session.admin ? h('a', { class: 'btn primary', href: '#/add' }, '+ Add your first monitor') : null));
    return;
  }

  if (q) {
    const hits = state.monitors.filter((m) => (!vis || vis.match.has(m.id)) && (m.name.toLowerCase().includes(q) || m.target.toLowerCase().includes(q))).sort(byName);
    fill(host, hits.length ? h('div', { class: 'branch root' }, hits.map((m) => row(m, null, `s${m.id}`, 0, false))) : h('p', { class: 'muted pad' }, 'No matches.'));
    return;
  }

  // The valve closed: every monitor (that the filter matches) alphabetically,
  // like search results.
  if (ui.flatList && (!vis || vis.match.size)) {
    ui.anyIcons = state.monitors.some((m) => m.icon);
    const all = state.monitors.filter((m) => !vis || vis.match.has(m.id)).sort(byName);
    fill(host, h('div', { class: 'branch root' }, all.map((m) => row(m, null, `f${m.id}`, 0, false))));
    return;
  }

  if (vis && !vis.match.size) {
    fill(host, h('p', { class: 'muted pad' }, ui.statusFilter ? `No ${filterTagsOn() ? 'filtered ' : ''}monitors are ${STATUS_LABEL[ui.statusFilter].toLowerCase()} right now.` : ui.tagExpr ? 'No monitors match this filter.' : ['No monitors have ', ui.tagFilter.size > 1 ? `${ui.tagMatch} of these tags.` : 'this tag.']));
    return;
  }

  ui.anyIcons = state.monitors.some((m) => m.icon);
  const roots = state.monitors.filter((m) => !m.parents.length && (!vis || vis.show.has(m.id))).sort(byName);
  fill(host, [
    ui.editMode ? h('div', {
      class: 'root-drop',
      ondragover: (e) => {
        if (!ui.drag) return;
        e.preventDefault();
        e.currentTarget.classList.add('over');
      },
      ondragleave: (e) => e.currentTarget.classList.remove('over'),
      ondrop: (e) => {
        e.preventDefault();
        e.currentTarget.classList.remove('over');
        if (ui.drag) move(ui.drag, null, false);
      },
    }, 'Drop here to move to the top level') : null,
    h('div', { class: 'branch root' }, roots.map((m) => branch(m, null, String(m.id), 0))),
  ]);
}

function streamClass(m) {
  if (m.unsupplied) return 'flow'; // can't be read, but what's under it still is
  if (m.status === 'down') return 'dry';
  if (m.status === 'blocked' || m.status === 'paused') return 'still';
  return 'flow';
}

function renderTagFilter() {
  const box = $('#tag-filter');
  box.hidden = !state.tags.length;
  if (!state.tags.length) return fill(box);
  tagFilterControls(box, 'side');
}

// The tag filter's controls, in the sidebar ('side') or Flows' filter
// panel ('falls'): tag pills with any/all, or the advanced filter.
function tagFilterControls(box, where) {
  if (ui.exprOpen === where) return exprEditor(box);
  const label = where === 'side' ? h('span', { class: 'tag-filter-label' }, 'Tags') : null;
  if (ui.tagExpr) {
    const expr = filterExpr(ui.tagExpr);
    return fill(box,
      label,
      h('span', { class: `expr-chip${expr?.error ? ' bad' : ''}`, title: expr?.error ? `Not filtering: ${expr.error}` : 'Advanced filter' },
        h('button', { type: 'button', class: 'expr-text', title: 'Edit the filter', onclick: () => openExprEditor(where) }, ui.tagExpr),
        h('button', { type: 'button', class: 'chip-x', 'aria-label': 'Clear the filter', title: 'Clear the filter', onclick: () => setTagExpr('') }, '×')),
      expr?.error ? h('span', { class: 'expr-error' }, expr.error) : null,
      h('a', { class: 'linkish admin-only', href: '#/settings/tags' }, 'Manage'));
  }
  const on = ui.tagFilter.size > 0;
  fill(box,
    label,
    state.tags.map((t) => {
      const active = ui.tagFilter.has(t.id);
      return tagPill(t, {
        cls: active ? 'on' : on ? 'off' : '',
        pressed: String(active),
        title: active ? `Stop filtering by ${t.name}` : `Show only monitors tagged ${t.name}`,
        onclick: () => {
          const next = new Set(ui.tagFilter);
          if (active) next.delete(t.id);
          else next.add(t.id);
          setTagFilter(next);
        },
      });
    }),
    on && state.tags.length > 1 ? matchToggle(ui.tagMatch, (mode) => setTagFilter(ui.tagFilter, mode)) : null,
    on ? h('button', { class: 'linkish', onclick: () => setTagFilter([]) }, 'Clear') : null,
    h('button', { class: 'linkish', title: 'Combine tags and monitor types with and, or and not', onclick: () => openExprEditor(where) }, 'Advanced'),
    h('a', { class: 'linkish admin-only', href: '#/settings/tags' }, 'Manage'));
}

// Opens the editor in the sidebar or in Flows' filter panel. Only one is
// open at a time, since they share element ids.
function openExprEditor(where = 'side') {
  ui.exprOpen = where;
  if (where === 'falls') ui.fallsFilter = true;
  renderTagFilter();
  renderFallsFilter();
  const input = $('#expr-input');
  input?.focus();
  input?.setSelectionRange(input.value.length, input.value.length);
}

// Back to the pills (Flows' panel stays open).
function closeExprEditor() {
  ui.exprOpen = false;
  renderTagFilter();
  renderFallsFilter();
}

// The panel under the Flows title: the same controls as the sidebar,
// straight into the advanced filter if that is the one in use.
function openFallsFilter() {
  if (ui.tagExpr) return openExprEditor('falls');
  ui.fallsFilter = true;
  renderFallsFilter();
}

function closeFallsFilter() {
  ui.fallsFilter = false;
  if (ui.exprOpen === 'falls') ui.exprOpen = false;
  renderFallsFilter();
}

function renderFallsFilter() {
  const host = $('#flow-filter-pop');
  if (!host) return;
  host.hidden = !ui.fallsFilter;
  if (host.hidden) fill(host);
  else tagFilterControls(host, 'falls');
  $('.falls-filter-btn')?.setAttribute('aria-expanded', String(!host.hidden));
}

// The advanced filter's editor (tagExprEditor in tags.js). Re-rendering an
// open editor (the 3s poll does) only rechecks it, so a half-typed filter
// survives.
function exprEditor(box) {
  if (box.querySelector('.expr-editor')) return box.exprCheck?.();
  tagExprEditor(box, {
    value: ui.tagExpr || pillsExpr(),
    tags: () => state.tags,
    types: FILTER_TYPES.filter((k) => state.monitors.some((m) => m.type === k)).map((key) => ({ key, label: TYPE_LABEL[key] })),
    describe: (expr) => (expr ? `${state.monitors.filter((m) => expr.test(m.tags, m.type)).length} of ${state.monitors.length} monitors match.` : 'Empty: no filter.'),
    applyLabel: 'Filter',
    onApply: (text) => {
      if (box.id === 'flow-filter-pop') ui.fallsFilter = false;
      setTagExpr(text);
    },
    onCancel: closeExprEditor,
    example: 'shows the switches at either site.',
  });
}

// A monitor's open problems in the list: a small mark for warning/severe.
function sevMark(m) {
  if (!m.sev || m.sev === 'info') return null;
  return h('span', {
    class: `sev-mark sev-${m.sev}`,
    title: m.issues.map((i) => `${SEVERITIES[i.severity].label}: ${i.name}${i.value ? ` (${i.value})` : ''}`).join('\n'),
  }, '!');
}

function tagDots(m) {
  const tags = tagsOf(m);
  if (!tags.length) return null;
  return h('span', { class: 'row-tags', title: `Tags: ${tags.map((t) => t.name).join(', ')}` },
    tags.slice(0, 5).map((t) => h('span', { class: 'tag-dot', style: { '--tag': t.color } })));
}

function branch(m, parentId, path, depth) {
  const kids = children(m).filter((k) => !treeView || treeView.show.has(k.id));
  const open = !ui.collapsed.has(path);
  const sub = kids.length && open ? kids.map((k) => branch(k, m.id, `${path}/${k.id}`, depth + 1)) : [];
  const wrap = h('div', { class: sub.length ? 'node-wrap subtree' : 'node-wrap' },
    row(m, parentId, path, depth, kids.length > 0),
    sub.length ? branchOf(m, sub) : null);
  // How many rows it holds: while off screen, a subtree is skipped as one
  // box of that height (.subtree in style.css)
  wrap.rows = 1 + sub.reduce((n, k) => n + k.rows, 0);
  if (sub.length) wrap.style.setProperty('--rows', wrap.rows);
  return wrap;
}

function branchOf(m, rows) {
  const cls = streamClass(m);
  const el = h('div', { class: `branch ${cls}` }, rows);
  listShown.branches.push({ el, id: m.id, cls });
  return el;
}

function row(m, parentId, path, depth, hasKids) {
  const active = ['monitor', 'snmp', 'items'].includes(ui.route?.name) ? ui.route.id === m.id : ui.route?.name === 'dashboard' && ui.info === m.id;
  const open = !ui.collapsed.has(path);
  // Under a parent in the tree: the others it hangs from. In a flat list
  // (search, the valve closed): all of them, but only if there are several.
  const otherParents = (parentId == null && m.parents.length < 2 ? [] : m.parents.filter((p) => p !== parentId))
    .map((p) => state.byId.get(p)?.name).filter(Boolean);

  const el = h('div', {
    class: `row ${m.status}${active ? ' active' : ''}${ui.selected.has(m.id) ? ' selected' : ''}${treeView && !treeView.match.has(m.id) ? ' context' : ''}`,
    draggable: ui.editMode ? 'true' : null,
    ondragstart: (e) => {
      // Only Edit mode moves monitors. Outside it a drag can still start on
      // an icon image or selected text, and must not turn into a move.
      if (!ui.editMode) {
        e.preventDefault();
        return;
      }
      ui.drag = dragSet(m.id, parentId);
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('text/plain', ui.drag.ids.join(','));
      el.classList.add('dragging');
      if (ui.drag.ids.length > 1) {
        document.querySelectorAll('#tree .row.selected').forEach((r) => r.classList.add('dragging'));
        const ghost = h('div', { class: 'drag-ghost' }, `${ui.drag.ids.length} monitors`);
        document.body.append(ghost);
        e.dataTransfer.setDragImage(ghost, 14, 14);
        setTimeout(() => ghost.remove());
      }
    },
    ondragend: () => {
      ui.drag = null;
      document.querySelectorAll('.drop-target,.dragging').forEach((n) => n.classList.remove('drop-target', 'dragging'));
    },
    ondragover: (e) => {
      if (!ui.editMode || !ui.drag || !canDrop(ui.drag, m.id)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
      el.classList.add('drop-target');
    },
    ondragleave: () => el.classList.remove('drop-target'),
    ondrop: (e) => {
      e.preventDefault();
      el.classList.remove('drop-target');
      if (ui.editMode && ui.drag && canDrop(ui.drag, m.id)) move(ui.drag, m.id, e.altKey);
    },
  },
  h('button', {
    class: `twisty${hasKids ? '' : ' leaf'}`,
    'aria-label': open ? 'Collapse' : 'Expand',
    'aria-expanded': hasKids ? String(open) : null,
    tabindex: hasKids ? 0 : -1,
    onclick: () => {
      if (!hasKids) return;
      if (open) ui.collapsed.add(path);
      else ui.collapsed.delete(path);
      store('collapsed', [...ui.collapsed]);
      renderTree();
    },
  }, hasKids ? (open ? '▾' : '▸') : ''),
  ui.editMode ? h('span', { class: 'grip', 'aria-hidden': 'true' }, '⠿') : null,
  // A click traces the monitor in Flows with its details open, as a
  // click there would; the details have a link to its full page. On a
  // monitor's full page (or its All data), it opens that monitor's page.
  h('a', {
    class: 'row-main',
    href: rowHref(m.id),
    draggable: 'false',
    onclick: (e) => {
      e.preventDefault();
      if (e.shiftKey || e.metaKey || e.ctrlKey) {
        toggleSelected(m.id, parentId);
        return;
      }
      // Decided now, not from the href: rows outlive a change of page.
      if (ui.route?.name !== 'dashboard') {
        location.hash = rowHref(m.id);
        return;
      }
      // Already on Flows: no re-route, so the diagram animates over.
      if (ui.popout === 'side') setPopout(null);
      setFocus(m.id, m.id);
    },
  },
    // With icons, the status dot sits on the icon's corner to save width.
    ui.anyIcons
      ? h('span', { class: `row-icon${m.icon ? '' : ' bare'}` }, iconEl(m.icon, 18), h('span', { class: `dot ${m.status}`, title: statusText(m) }))
      : h('span', { class: `dot ${m.status}`, title: statusText(m) }),
    h('span', { class: 'row-name', title: m.name }, m.name),
    sevMark(m),
    tagDots(m),
    otherParents.length ? h('span', { class: 'also', title: `${parentId == null ? 'Under' : 'Also under'}: ${otherParents.join(', ')}` }, '⑂') : null),
  ui.editMode
    ? h('span', { class: 'row-actions' },
      h('button', { class: 'icon-btn', title: 'Add a monitor under this one', onclick: () => go(`#/add?parent=${m.id}`) }, '+'),
      h('button', { class: 'icon-btn', title: 'Move…', onclick: () => moveDialog(dragSet(m.id, parentId)) }, '⇅'),
      h('button', { class: 'icon-btn', title: 'Edit settings', onclick: () => go(`#/monitor/${m.id}/edit`) }, '✎'),
      parentId != null ? h('button', {
        class: 'icon-btn',
        title: `Detach from ${state.byId.get(parentId)?.name}`,
        onclick: () => unlink(parentId, m.id),
      }, '⨯') : null)
    // The uptime shows when the list is wide enough, and is in the tooltip.
    : h('span', { class: 'row-meta', title: m.type === 'group' || m.uptime24 == null ? null : `Uptime (24h): ${fmtPct(m.uptime24)}` },
      m.type === 'group' ? h('span', { class: 'muted small' }, `${m.children.length}`) : [
        heartbeatBar(m.beats, 10, { compact: true }),
        h('span', { class: 'pct' }, listPct(m.uptime24)),
        h('span', { class: `dot meta-dot ${m.status}`, title: statusText(m) }),
      ]));
  el.style.setProperty('--depth', depth);
  listShown.rows.push({ el, id: m.id, state: rowState(m) });
  return el;
}

// What dragging (or ⇅ on) a row moves: the row's monitor, or the whole
// selection when the row is part of it. `from` maps each id to the parent
// it is moved away from (undefined = all of them, for monitors picked in
// Flows).
function dragSet(id, parentId) {
  const ids = ui.selected.has(id) && ui.selected.size > 1 ? [...ui.selected] : [id];
  const from = new Map(ids.map((x) => [x, ui.selFrom.get(x)]));
  from.set(id, parentId);
  return { ids, from };
}

const selectionSet = () => ({ ids: [...ui.selected], from: new Map([...ui.selected].map((x) => [x, ui.selFrom.get(x)])) });

function canDrop({ ids }, targetId) {
  return !ids.includes(targetId) && !ids.some((id) => descendantsOf(id).has(targetId));
}

async function move({ ids, from }, toParentId, link) {
  if (ids.length === 1 && from.get(ids[0]) === toParentId) return;
  try {
    const res = await api('monitors/move', {
      method: 'POST',
      body: { moves: ids.map((id) => ({ id, fromParentId: from.get(id) })), toParentId, link },
    });
    const target = toParentId == null ? 'the top level' : state.byId.get(toParentId)?.name;
    const what = ids.length === 1 ? state.byId.get(ids[0])?.name : `${res.moved} monitor${res.moved === 1 ? '' : 's'}`;
    const along = res.along ? `, with ${res.along} more under ${res.moved === 1 ? 'it' : 'them'}` : '';
    toast(link ? `${what} ${res.moved === 1 ? 'is' : 'are'} now also under ${target}${along}` : `Moved ${what} to ${target}${along}`, 'success');
    if (!link) for (const id of ids) ui.selFrom.delete(id); // they are under new parents now
    if (toParentId != null) {
      // make sure the new location is visible
      for (const k of [...ui.collapsed]) if (k.endsWith(`/${toParentId}`) || k === String(toParentId)) ui.collapsed.delete(k);
    }
    refresh();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function unlink(parentId, childId) {
  try {
    await api('edges/remove', { method: 'POST', body: { parentId, childId } });
    toast(`Detached ${state.byId.get(childId)?.name} from ${state.byId.get(parentId)?.name}`, 'success');
    refresh();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Touch-friendly alternative to drag and drop, also for the whole selection.
function moveDialog(set) {
  const { ids, from } = set;
  const blocked = new Set(ids.flatMap((id) => [id, ...descendantsOf(id)]));
  const options = state.monitors.filter((x) => !blocked.has(x.id)).sort(byName);
  const one = ids.length === 1 ? state.byId.get(ids[0]) : null;
  const fromParentId = one ? from.get(one.id) : undefined;
  const select = h('select', { id: 'move-target' },
    h('option', { value: '' }, '— Top level (no parent) —'),
    options.map((o) => h('option', { value: o.id, selected: o.id === fromParentId }, o.name)));
  const keep = h('input', { type: 'checkbox', id: 'move-keep' });
  modal(one ? `Move ${one.name}` : `Move ${ids.length} monitors`, h('div', null,
    h('div', { class: 'field' }, h('label', { for: 'move-target' }, 'Place under'), select),
    one && fromParentId != null ? h('label', { class: 'check' }, keep,
      h('span', null, `Keep it under ${state.byId.get(fromParentId)?.name} too (add as an extra parent)`)) : null,
    one ? null : [
      h('label', { class: 'check' }, keep, h('span', null, 'Keep their current parents too (add as an extra parent)')),
      h('p', { class: 'muted small' }, 'A selected monitor whose parent is selected too stays under it, so whole branches move together.'),
    ]),
  [{
    label: 'Move',
    onClick: () => move(set, select.value ? Number(select.value) : null, keep.checked && select.value !== ''),
  }]);
}

// The monitors the list shows: the filter's matches (not the faded
// ancestors), narrowed by the search.
function listedIds() {
  const vis = filterView();
  const q = ui.search.trim().toLowerCase();
  return state.monitors.filter((m) => (!vis || vis.match.has(m.id)) && (!q || m.name.toLowerCase().includes(q) || m.target.toLowerCase().includes(q))).map((m) => m.id);
}

// Whether the selection is exactly what the list shows (select all's "on").
const allListedSelected = (listed) => listed.length > 0 && listed.length === ui.selected.size && listed.every((id) => ui.selected.has(id));

// Selects exactly what the list shows (clears it when that's selected already).
function selectAll() {
  const listed = listedIds();
  if (allListedSelected(listed)) return setSelection([]);
  for (const id of listed) ui.selFrom.delete(id); // not picked under one particular parent
  setSelection(listed);
}

function renderTreeSelect() {
  const box = $('#tree-select');
  const n = ui.selected.size;
  box.hidden = !n;
  if (!n) {
    if (menuOpen('sel-tags')) closeMenu();
    return fill(box);
  }
  const sel = [...ui.selected].map((id) => state.byId.get(id)).filter(Boolean);
  const active = sel.filter((m) => m.active);
  const listed = listedIds();
  const checkable = sel.filter((m) => m.active && m.type !== 'group');
  fill(box,
    h('div', { class: 'tree-select-head' },
      h('strong', null, `${n} selected`),
      allListedSelected(listed) ? null : h('button', { class: 'btn small ghost', onclick: selectAll }, `Select all ${listed.length}`),
      h('button', { class: 'btn small ghost', onclick: () => setSelection([]) }, 'Clear')),
    h('div', { class: 'tree-select-body' },
    h('div', { class: 'tree-select-actions' },
      h('button', {
        class: `btn small${menuOpen('sel-tags') ? ' on' : ''}`,
        'aria-haspopup': 'menu',
        'aria-expanded': String(menuOpen('sel-tags')),
        'data-menu': 'sel-tags',
        onclick: (e) => tagMenu(e.currentTarget, 'sel-tags', () => [...ui.selected].map((x) => state.byId.get(x)).filter(Boolean)),
      }, actionIcon('tag', 15), 'Tags'),
      active.length ? h('button', {
        class: 'btn small',
        title: `Pause monitoring ${active.length === n ? 'them' : `the ${active.length} running`}`,
        onclick: () => bulkSet(sel.map((m) => m.id), { active: false }, `Paused ${active.length === 1 ? active[0].name : `${active.length} monitors`}`),
      }, actionIcon('pause', 15), 'Pause') : null,
      active.length < n ? h('button', {
        class: 'btn small',
        title: `Resume monitoring the ${n - active.length} paused`,
        onclick: () => bulkSet(sel.map((m) => m.id), { active: true }, `Resumed ${n - active.length === 1 ? sel.find((m) => !m.active).name : `${n - active.length} monitors`}`),
      }, actionIcon('play', 15), 'Resume') : null,
      checkable.length ? h('button', { class: 'btn small', onclick: () => checkMany(checkable) }, actionIcon('refresh', 15), 'Check now') : null,
      h('button', { class: 'btn small', onclick: () => bulkEditDialog(sel) }, actionIcon('settings', 15), 'Edit settings…'),
      h('button', { class: 'btn small', onclick: () => moveDialog(selectionSet()) }, 'Move…')),
    h('p', { class: 'muted small' }, ui.editMode ? 'Drag any of them to move them all.' : 'Shift-click to add or remove more.')));
}

async function bulkSet(ids, set, done) {
  try {
    await api('monitors/bulk', { method: 'POST', body: { ids, set } });
    toast(done, 'success');
    await refresh();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function checkMany(list) {
  toast(`Checking ${list.length === 1 ? list[0].name : `${list.length} monitors`}…`);
  const results = await Promise.allSettled(list.map((m) => api(`monitors/${m.id}/check`, { method: 'POST' })));
  const failed = results.filter((r) => r.status === 'rejected').length;
  toast(failed ? `${failed} of ${list.length} checks couldn’t start` : `Checked ${list.length === 1 ? list[0].name : `${list.length} monitors`}`, failed ? 'error' : 'success');
  refresh();
}

// Settings the bulk edit can change on every selected monitor (and, when
// they're all one type, that type's own settings). Only the ones ticked
// (ticked by editing them) are saved; the rest stay as each monitor has them.
const BULK_FIELDS = [
  { key: 'interval', label: 'Check every (s)', type: 'number' },
  { key: 'retries', label: 'Retries before down', type: 'number' },
  { key: 'retryInterval', label: 'Retry every (s)', type: 'number' },
  { key: 'timeout', label: 'Timeout (s)', type: 'number' },
  { key: 'resendInterval', label: 'Remind every N down checks (0 = alert once)', type: 'number' },
  { key: 'parentMode', label: 'With several parents, blocked when', type: 'select', options: [{ value: 'all', label: 'any parent is down' }, { value: 'any', label: 'every parent is down' }] },
  { key: 'active', label: 'Monitoring', type: 'select', options: [{ value: 'true', label: 'Running' }, { value: 'false', label: 'Paused' }] },
];

async function bulkEditDialog(sel) {
  let rows;
  try {
    rows = await api('monitors/settings', { method: 'POST', body: { ids: sel.map((m) => m.id) } });
  } catch (err) {
    return toast(err.message, 'error');
  }
  const types = new Set(rows.map((r) => r.type));
  const type = types.size === 1 ? [...types][0] : null;
  const typeFields = type ? (TYPE_FIELDS[type] ?? []) : [];
  const set = {};
  const config = {};
  const mixed = new Map(); // settings that differ now: key -> label
  const common = (get) => {
    const vals = new Set(rows.map((r) => JSON.stringify(get(r) ?? null)));
    return vals.size === 1 ? JSON.parse([...vals][0]) : undefined;
  };
  // one setting: a tick ("change this") and the field, ticked by editing it
  const line = (f, current, target) => {
    const tick = h('input', { type: 'checkbox', 'aria-label': `Change ${f.label}` });
    const onChange = (v) => {
      target[f.key] = f.key === 'active' ? v === 'true' : v;
      tick.checked = true;
    };
    tick.onchange = () => {
      if (!tick.checked) delete target[f.key];
      else if (!(f.key in target)) target[f.key] = current ?? (f.type === 'checkbox' ? false : '');
    };
    const shown = { ...f, key: `bulk-${f.key}`, def: undefined, options: f.options?.map((o) => (typeof o === 'string' ? o : o.value)) };
    const el = field(shown, current === undefined ? undefined : f.key === 'active' ? String(current) : current, onChange);
    // a select's options with their labels, and "Mixed" when they differ
    const select = el.querySelector?.('select');
    if (select && f.options) {
      fill(select, current === undefined ? h('option', { value: '', selected: true, disabled: true }, 'Mixed') : null,
        f.options.map((o) => {
          const value = typeof o === 'string' ? o : o.value;
          return h('option', { value, selected: current !== undefined && String(current) === value }, typeof o === 'string' ? o : o.label);
        }));
    }
    const input = el.querySelector?.('input:not([type=checkbox]), textarea');
    if (input && current === undefined) {
      input.value = '';
      input.placeholder = 'Mixed';
    }
    if (current === undefined) mixed.set(target === set ? f.key : `config.${f.key}`, f.label);
    return h('div', { class: 'bulk-line' }, tick, el);
  };
  const body = h('div', { class: 'bulk-edit' },
    h('p', { class: 'muted small' }, `Tick a setting (or just change it) to set it on all ${rows.length}. Untouched settings stay as each monitor has them; “Mixed” means they differ now.`),
    BULK_FIELDS.map((f) => line(f, common((r) => r[f.key]), set)),
    typeFields.length ? [
      h('h4', null, `${TYPE_LABEL[type]} settings`),
      typeFields.map((f) => line(f, common((r) => r.config?.[f.key]), config)),
    ] : h('p', { class: 'muted small' }, types.size > 1 ? 'They’re of different types, so only these general settings can be changed together.' : ''));
  modal(`Edit ${rows.length === 1 ? sel[0].name : `${rows.length} monitors`}`, body, [{
    label: 'Save',
    onClick: async () => {
      if (!Object.keys(set).length && !Object.keys(config).length) {
        toast('Nothing to change: tick or edit a setting first');
        return false;
      }
      // a ticked "Mixed" setting left empty would blank it everywhere
      const empty = [...Object.entries(set), ...Object.entries(config).map(([k, v]) => [`config.${k}`, v])]
        .find(([k, v]) => mixed.has(k) && (v === '' || v == null));
      if (empty) {
        toast(`Give “${mixed.get(empty[0])}” a value, or untick it`, 'error');
        return false;
      }
      for (const f of BULK_FIELDS) if (f.type === 'number' && f.key in set) set[f.key] = Number(set[f.key]);
      try {
        const res = await api('monitors/bulk', { method: 'POST', body: { ids: rows.map((r) => r.id), set, config } });
        toast(`Updated ${res.monitors === 1 ? sel[0].name : `${res.monitors} monitors`}`, 'success');
        await refresh();
      } catch (err) {
        toast(err.message, 'error');
        return false;
      }
    },
  }]);
}

// ---- layout: list width and pop-out -------------------------------------------

const SIDE_W = { min: 220, def: 380 };

function setSideWidth(px, save = true) {
  const handle = $('#side-resize');
  const max = Math.max(SIDE_W.min, Math.min(900, Math.round(window.innerWidth * 0.6)));
  const w = Math.round(Math.min(max, Math.max(SIDE_W.min, px)));
  // On the grid itself, and not inherited (@property in style.css): set on
  // the root it restyled every element on the page at each step of a drag.
  $('.layout').style.setProperty('--side-w', `${w}px`);
  handle.setAttribute('aria-valuemin', SIDE_W.min);
  handle.setAttribute('aria-valuemax', max);
  handle.setAttribute('aria-valuenow', w);
  if (save) store('sideWidth', w);
}

// Drag the handle (or use the arrow keys on it); double-click resets.
function initSideResize() {
  const handle = $('#side-resize');
  setSideWidth(storage('sideWidth', SIDE_W.def), false);
  new ResizeObserver(() => fitBeats()).observe($('#tree'));
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = { x: e.clientX, w: $('.side').getBoundingClientRect().width };
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // pointer already gone
    }
    document.body.classList.add('resizing');
    const move = (ev) => setSideWidth(start.w + ev.clientX - start.x, false);
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      document.body.classList.remove('resizing');
      setSideWidth($('.side').getBoundingClientRect().width);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  });
  handle.addEventListener('dblclick', () => setSideWidth(SIDE_W.def));
  handle.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (!step) return;
    e.preventDefault();
    setSideWidth($('.side').getBoundingClientRect().width + step * (e.shiftKey ? 4 : 1));
  });
}

// The gap between Flows and Recent events: drag it to set the map's
// height, double-click for automatic again.
function fallsResizer() {
  const setH = (px, save) => {
    ui.fallsHeight = flow.setHeight(px);
    handle.setAttribute('aria-valuenow', ui.fallsHeight ?? Math.round($('.flow-map').getBoundingClientRect().height));
    if (save) store('fallsHeight', ui.fallsHeight);
  };
  const mapH = () => $('.flow-map').getBoundingClientRect().height;
  const handle = h('div', {
    class: 'falls-resize',
    role: 'separator',
    'aria-orientation': 'horizontal',
    'aria-label': 'Height of Flows',
    tabindex: 0,
    title: 'Drag to resize Flows. Double-click for automatic.',
    onpointerdown: (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const start = { y: e.clientY, h: mapH() };
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // pointer already gone
      }
      document.body.classList.add('resizing-v');
      const move = (ev) => setH(start.h + ev.clientY - start.y, false);
      const end = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
        document.body.classList.remove('resizing-v');
        setH(ui.fallsHeight, true);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    },
    ondblclick: () => setH(null, true),
    onkeydown: (e) => {
      const step = { ArrowUp: -24, ArrowDown: 24 }[e.key];
      if (!step) return;
      e.preventDefault();
      setH(mapH() + step * (e.shiftKey ? 4 : 1), true);
    },
  });
  return handle;
}

const popIcon = (out) => svg('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
  svg('path', { d: out ? 'M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9' : 'M13.5 6.5h-4v-4M9.5 6.5L14 2M2.5 9.5h4v4M6.5 9.5L2 14' }));

function paintPopButton(btn, which, name) {
  if (!btn) return;
  const on = ui.popout === which;
  btn.setAttribute('aria-pressed', String(on));
  btn.title = on ? 'Back to the normal view (Esc)' : `Pop out ${name}`;
  btn.setAttribute('aria-label', btn.title);
  fill(btn, popIcon(!on));
}

// Pop the monitor list or Flows out to fill the window (null = neither).
function setPopout(which) {
  ui.popout = which;
  document.body.classList.toggle('popout', Boolean(which));
  document.body.classList.toggle('popout-side', which === 'side');
  document.body.classList.toggle('popout-falls', which === 'falls');
  paintPopButton($('#side-pop'), 'side', 'the monitor list');
  paintPopButton($('#falls-pop'), 'falls', 'Flows');
  flow?.setExpanded(which === 'falls' || ui.phone);
  $('#tab-list').setAttribute('aria-pressed', String(which === 'side'));
}

// A sheet on a phone (a monitor's details, the filter) follows a finger down
// and goes when it's pulled far or flicked; otherwise it springs back. Only
// from the top of its scroll, so scrolling inside it still works.
function swipeAway(el, close) {
  let drag = null;
  el.addEventListener('touchstart', (e) => {
    drag = ui.phone && e.touches.length === 1 && el.scrollTop <= 0
      ? { y0: e.touches[0].clientY, t0: performance.now(), dy: 0, on: null }
      : null;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!drag) return;
    drag.dy = e.touches[0].clientY - drag.y0;
    // the first move decides: up scrolls the sheet, down pulls it
    if (drag.on === null && Math.abs(drag.dy) > 3) drag.on = drag.dy > 0;
    if (!drag.on) {
      if (drag.on === false) drag = null;
      return;
    }
    e.preventDefault();
    el.style.transition = 'none';
    el.style.transform = `translateY(${Math.max(0, drag.dy)}px)`;
  }, { passive: false });
  const end = () => {
    if (!drag?.on) {
      drag = null;
      return;
    }
    const { dy, t0 } = drag;
    drag = null;
    const flick = dy > 30 && dy / (performance.now() - t0) > 0.5;
    el.style.transition = 'transform 0.2s ease-out';
    if (dy > Math.min(120, el.offsetHeight / 3) || flick) {
      el.style.transform = 'translateY(105%)';
      setTimeout(() => {
        el.style.transition = '';
        el.style.transform = '';
        close();
      }, 190);
    } else {
      el.style.transform = '';
      setTimeout(() => (el.style.transition = ''), 210);
    }
  };
  el.addEventListener('touchend', end);
  el.addEventListener('touchcancel', end);
}

// ---- phones -------------------------------------------------------------------
// Narrow screens (and phones on their side) get their own layout (body.phone in
// style.css): the counts at the top, a menu at the bottom, Flows filling
// everything between, and the monitor list, the filter and a monitor's details
// as sheets over it.

const PHONE = matchMedia('(max-width: 700px), (max-height: 500px) and (pointer: coarse)');

function applyPhone() {
  ui.phone = PHONE.matches;
  document.body.classList.toggle('phone', ui.phone);
  if (ui.popout) setPopout(null);
  else flow?.setExpanded(ui.phone);
}

function initPhone() {
  $('#tab-falls').append(sourceMark(), h('span', { class: 'sr-only' }, 'Flows'));
  // The middle button: to Flows, and once there, back to everything.
  $('#tab-falls').addEventListener('click', (e) => {
    if (ui.route?.name !== 'dashboard') return; // the link takes you there
    e.preventDefault();
    if (ui.popout) return setPopout(null);
    if (ui.fallsFilter) return closeFallsFilter();
    if (ui.focus != null || ui.info != null) return setFocus(null, null);
    flow?.fit();
  });
  $('#tab-list').addEventListener('click', () => {
    if (ui.fallsFilter) closeFallsFilter();
    setPopout(ui.popout === 'side' ? null : 'side');
  });
  // Pinching the bars would zoom the whole page.
  for (const bar of ['#tabbar', '#phone-stats']) {
    for (const t of ['gesturestart', 'gesturechange']) $(bar).addEventListener(t, (e) => e.preventDefault());
  }
  PHONE.addEventListener('change', applyPhone);
  applyPhone();
}

// ---- dashboard --------------------------------------------------------------

let flow;
let eventsCache = { at: 0, version: -1, key: null, list: [], loading: null };

async function renderDashboard(isUpdate = false) {
  const main = $('#main');
  if (!isUpdate || !main.querySelector('.dashboard')) {
    const flowBox = h('div', { class: 'flow-map' });
    flow = new FlowView(flowBox, {
      onSelect: selectNode,
      onExpand: expandNode,
      onClear: () => (ui.selected.size ? setSelection([]) : setFocus(null, null)),
      onToggle: (id) => toggleSelected(id),
      onMarquee: setSelection,
      view: ui.flowView,
      height: ui.fallsHeight,
      layout: ui.fallsLayout,
      onLayout: (mode) => {
        ui.fallsLayout = mode;
        store('fallsLayout', mode);
      },
    });
    if (ui.phone) flow.setExpanded(true);
    fill(main, h('div', { class: 'dashboard' },
      h('div', { class: 'stat-row', id: 'dash-stats' }),
      h('section', { class: 'card falls' },
        h('div', { class: 'card-head' },
          // title and legend wrap as they need to; Select and the pop-out
          // button stay in the top right corner
          h('div', { class: 'falls-head-main' },
            h('div', { class: 'falls-title' }, h('h2', null, 'Flows'), h('div', { id: 'flow-focus', class: 'flow-focus', 'aria-live': 'polite' })),
            h('div', { class: 'falls-tools' },
              h('div', { class: 'legend' },
                h('span', { class: 'key flow' }, 'Flowing'),
                h('span', { class: 'key dry' }, 'Dry — source down'),
                h('span', { class: 'key still' }, 'Still — blocked/paused')))),
          h('div', { id: 'flow-filter-pop', class: 'expr-pop', role: 'group', 'aria-label': 'Tag filter', hidden: true }),
          h('div', { class: 'falls-corner' },
            h('button', {
              id: 'select-toggle',
              class: 'btn small admin-only',
              title: 'Select monitors to tag or move them. Shortcut: shift-click, or hold shift and drag a box.',
              onclick: () => {
                ui.selectMode = !ui.selectMode;
                if (!ui.selectMode) ui.selected.clear();
                renderDashboard(true);
              },
            }, 'Select'),
            h('button', {
              id: 'falls-pop',
              class: 'btn small pop-btn',
              onclick: () => setPopout(ui.popout === 'falls' ? null : 'falls'),
            }))),
        h('div', { id: 'falls-body', class: 'falls-body' },
          h('div', { class: 'falls-diagram' }, flowBox, h('div', { id: 'flow-empty' })),
          h('aside', { id: 'flow-info', class: 'flow-info', 'aria-label': 'Monitor details', hidden: true })),
        // Below the diagram and sticky, so it never pushes the nodes around.
        h('div', { id: 'flow-select', class: 'flow-select', 'aria-live': 'polite', hidden: true })),
      fallsResizer(),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', null, 'Recent events'), h('div', { id: 'dash-events-note' })),
        h('div', { id: 'dash-events' }))));
    paintPopButton($('#falls-pop'), 'falls', 'Flows');
    swipeAway($('#flow-info'), () => setFocus(ui.focus, null));
    swipeAway($('#flow-filter-pop'), closeFallsFilter);
  }
  const c = counts();
  // Each count is a filter: click to show only those, again to show all.
  fill($('#dash-stats'),
    ['up', 'down', 'blocked', 'pending', 'paused'].map((k) => {
      const on = ui.statusFilter === k;
      return h('button', {
        type: 'button',
        class: `stat ${k} stat-filter${on ? ' on' : ''}${ui.statusFilter && !on ? ' off' : ''}`,
        'aria-pressed': String(on),
        disabled: !c[k] && !on,
        title: on ? 'Show every status again' : `Show only the ${STATUS_LABEL[k].toLowerCase()} monitors`,
        onclick: () => setStatusFilter(k),
      },
      h('div', { class: 'stat-num' }, c[k]),
      h('div', { class: 'stat-label' }, h('span', { class: `dot ${k}` }), STATUS_LABEL[k]));
    }));

  const vis = filterView();
  if (ui.focus !== SOURCE && !state.byId.has(ui.focus)) ui.focus = null;
  if (!state.byId.has(ui.info)) ui.info = null;
  // A filter never moves you off the monitor you're tracing: if it hides that
  // monitor, it stays (with the chain above it, as context) until you leave
  // the trace, and simply has nothing matching below it.
  const keep = vis && ui.focus != null && ui.focus !== SOURCE && !vis.show.has(ui.focus) ? new Set([ui.focus, ...ancestorsOf(ui.focus)]) : null;
  const shown = state.monitors.filter((m) => !vis || vis.show.has(m.id) || keep?.has(m.id))
    .map((m) => {
      const src = m.suppliedBy == null ? null : state.byId.get(m.suppliedBy);
      return { ...m, tagList: tagsOf(m), context: Boolean(vis && !vis.match.has(m.id)), supplierKind: src?.sourceServer ?? null, supplierName: src?.name ?? null };
    });
  flow.render(shown, ui.focus, { selected: ui.selected, selectMode: ui.selectMode });
  const toggle = $('#select-toggle');
  toggle.setAttribute('aria-pressed', String(ui.selectMode));
  toggle.textContent = ui.selectMode ? 'Done selecting' : 'Select';
  renderFocusBar(vis);
  renderFallsFilter();
  renderSelectBar();
  renderInfo();
  fill($('#flow-empty'), state.loaded && state.monitors.length && !shown.length
    ? h('div', { class: 'empty' }, h('p', null, ui.statusFilter ? `No ${filterTagsOn() ? 'filtered ' : ''}monitors are ${STATUS_LABEL[ui.statusFilter].toLowerCase()} right now.` : 'No monitors have the tags you are filtering by.'),
      h('button', {
        class: 'btn',
        onclick: () => {
          ui.statusFilter = null;
          setTagFilter([]);
        },
      }, 'Clear the filter'))
    : state.loaded && !state.monitors.length && !session.admin
    ? h('div', { class: 'empty' }, h('p', null, 'No monitors to show you yet. An admin picks what your account sees.'))
    : state.loaded && !state.monitors.length
    ? h('div', { class: 'empty' },
      h('p', null, 'Start at the top: add the thing everything else depends on (your WAN, a router), then add monitors beneath it.'),
      h('a', { class: 'btn primary', href: '#/add' }, '+ Add monitor'))
    : '');

  // With a tag filter, only the events of the monitors it matches.
  const evKey = vis ? [...vis.match].sort((a, b) => a - b).join(',') : '*';
  if (eventsCache.key !== evKey || (eventsCache.version !== state.version && Date.now() - eventsCache.at > 5000)) {
    Object.assign(eventsCache, { at: Date.now(), version: state.version, key: evKey });
    const load = !vis ? api('events') : vis.match.size ? api('events', { method: 'POST', body: { monitorIds: [...vis.match] } }) : Promise.resolve([]);
    // a redraw meanwhile waits for the same answer instead of showing the old list
    eventsCache.loading = load.catch(() => []).then((list) => {
      if (eventsCache.key === evKey) eventsCache.list = list;
    });
  }
  await eventsCache.loading;
  if (eventsCache.key !== evKey) return; // the filter changed meanwhile
  const events = eventsCache.list.filter((e) => e.status !== 4).slice(0, 15);
  fill($('#dash-events-note'), vis ? h('span', { class: 'muted small' }, `for the ${vis.match.size} filtered monitor${vis.match.size === 1 ? '' : 's'}`) : null);
  fill($('#dash-events'), events.length ? eventTable(events, true) : h('p', { class: 'muted' }, vis ? 'No events for the filtered monitors yet.' : 'No events yet.'));
}

// Clicking a node traces its lineage; clicking it again shows everything.
// The source (SOURCE) traces everything by distance; it has no details.
function selectNode(id) {
  if (ui.focus === id) setFocus(null, null);
  else setFocus(id, ui.info == null || id === SOURCE ? null : id);
}

function expandNode(id) {
  setFocus(id, ui.info === id ? null : id);
}

async function applyTag(tag, ids, remove) {
  try {
    const res = await api(`tags/${tag.id}/apply`, { method: 'POST', body: { monitorIds: ids, downstream: ui.tagDownstream, remove } });
    const n = res.monitors === 1 ? '1 monitor' : `${res.monitors} monitors`;
    toast(remove ? `Removed ${tag.name} from ${n}` : `Tagged ${n} with ${tag.name}`, 'success');
    await refresh();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Shown while monitors are selected: each tag's state across the selection
// (and with "Include downstream", everything below it too).
function renderSelectBar() {
  const box = $('#flow-select');
  const ids = [...ui.selected];
  box.hidden = !ids.length && !ui.selectMode;
  if (box.hidden) return fill(box);
  if (!ids.length) {
    return fill(box, h('span', { class: 'muted small' },
      'Tap monitors to select them, or drag a box around them. Then pick tags to add or remove. Two fingers move and zoom the map.'));
  }
  const targets = new Set(ids);
  if (ui.tagDownstream) for (const id of ids) for (const d of descendantsOf(id)) targets.add(d);
  const list = [...targets].map((id) => state.byId.get(id)).filter(Boolean);
  const extra = list.length - ids.length;
  fill(box,
    h('div', { class: 'sel-head' },
      h('strong', null, `${ids.length} selected`),
      extra ? h('span', { class: 'muted small' }, ` + ${extra} downstream`) : null,
      h('label', { class: 'check sel-down' },
        h('input', {
          type: 'checkbox',
          checked: ui.tagDownstream,
          onchange: (e) => {
            ui.tagDownstream = e.target.checked;
            renderSelectBar();
          },
        }),
        h('span', null, 'Include downstream')),
      h('button', { class: 'btn small ghost', onclick: () => setSelection([]) }, 'Clear')),
    h('div', { class: 'sel-tags' },
      state.tags.map((t) => {
        const n = list.filter((m) => m.tags.includes(t.id)).length;
        const all = n === list.length;
        return tagPill(t, {
          cls: `sel-tag ${all ? 'on' : n ? 'some' : 'none'}`,
          pressed: all ? 'true' : n ? 'mixed' : 'false',
          title: all ? `Remove ${t.name} from all ${list.length}` : n ? `Add ${t.name} to the other ${list.length - n}` : `Add ${t.name} to ${list.length === 1 ? 'it' : `all ${list.length}`}`,
          extra: h('span', { class: 'tag-state', 'aria-hidden': 'true' }, all ? '✓' : n ? `${n}/${list.length}` : '+'),
          onclick: () => applyTag(t, ids, all),
        });
      }),
      h('button', { class: 'btn small ghost', onclick: () => newTagDialog(state.tags, (tag) => applyTag(tag, ids, false)) }, '+ New tag')));
}

function setFocus(focus, info) {
  ui.focus = focus;
  ui.info = info;
  // Keep the URL shareable without triggering a re-route (which would
  // rebuild the diagram and skip the animation).
  const qs = new URLSearchParams();
  if (focus != null) qs.set('focus', focus);
  if (info != null) qs.set('info', info);
  history.replaceState(null, '', `#/${qs.size ? `?${qs}` : ''}`);
  renderDashboard(true);
  renderTree(); // the list highlights the monitor whose details are open
  if (info != null && matchMedia('(max-width: 1100px)').matches) $('#flow-info')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderFocusBar(vis) {
  const f = state.byId.get(ui.focus);
  const filtered = state.tags.filter((t) => ui.tagFilter.has(t.id));
  const showAll = h('button', { class: 'btn small', onclick: () => setFocus(null, null) }, 'Show all');
  // The filter in use (click it to edit it), or a button to add one.
  const toggleEditor = () => (ui.fallsFilter ? closeFallsFilter() : openFallsFilter());
  const filterChip = vis ? h('span', { class: 'focus-chip filter-chip' },
    h('button', { type: 'button', class: 'filter-edit falls-filter-btn', title: 'Edit the filter', 'aria-expanded': String(ui.fallsFilter), onclick: toggleEditor },
      ui.statusFilter ? h('span', { class: 'filter-status' }, h('span', { class: `dot ${ui.statusFilter}` }), STATUS_LABEL[ui.statusFilter]) : null,
      ui.tagExpr ? h('code', { class: 'filter-expr' }, ui.tagExpr) : [
        filtered.length > 1 ? h('span', { class: 'filter-match', title: TAG_MATCH[ui.tagMatch].title }, matchIcon(ui.tagMatch)) : null,
        filtered.map((t) => tagPill(t)),
      ],
      h('span', { class: 'muted' }, `${vis.match.size} of ${state.monitors.length}`)),
    h('button', {
      class: 'chip-x',
      'aria-label': 'Clear the filter',
      title: 'Clear the filter',
      onclick: () => {
        ui.statusFilter = null;
        setTagFilter([]);
        renderSummary();
      },
    }, '×'))
    : state.tags.length ? h('button', {
      type: 'button',
      class: 'btn small ghost falls-filter-btn',
      title: 'Show only monitors with certain tags',
      'aria-expanded': String(ui.fallsFilter),
      onclick: toggleEditor,
    }, '+ Filter') : null;
  // Phones: a funnel instead of the chip or "+ Filter" (lit while one is on).
  const funnel = state.tags.length ? h('button', {
    type: 'button',
    class: `btn small falls-filter-btn filter-icon${vis ? ' on' : ''}`,
    title: vis ? 'Edit the filter' : 'Show only monitors with certain tags',
    'aria-label': vis ? `Filter: ${vis.match.size} of ${state.monitors.length} monitors` : 'Filter',
    'aria-expanded': String(ui.fallsFilter),
    onclick: toggleEditor,
  }, svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('path', { d: 'M4 5h16l-6 7.5V18l-4 2v-7.5z' }))) : null;
  // What's traced: the name, then the rest on one line, scrolling like a news
  // ticker when it doesn't fit (tickers(), after it's on screen). On phones
  // the chip's × replaces Show all.
  const traceChip = (dot, name, rest) => h('span', { class: 'focus-chip trace-chip' },
    h('span', { class: `dot ${dot}` }),
    h('span', { class: 'chip-name' }, name),
    h('span', { class: 'chip-ticker muted' }, h('span', { class: 'chip-ticker-text' }, rest)),
    h('button', { class: 'chip-x trace-x', 'aria-label': 'Show everything', title: 'Show everything', onclick: () => setFocus(null, null) }, '×'));
  let parts;
  if (ui.focus === SOURCE) {
    const n = vis ? vis.match.size : state.monitors.length;
    parts = [funnel, filterChip, traceChip('source', 'Upstream Kuma', `· ${n === 1 ? '1 monitor' : `${n} monitors`}, smaller the further downstream`), showAll];
  } else if (!f) {
    parts = [funnel, filterChip, state.monitors.length && !vis ? h('span', { class: 'muted small' }, 'Click a monitor to trace what it depends on') : null];
  } else {
    const rel = lineage(state.monitors, f.id);
    const matching = vis ? [...rel.down.keys()].filter((id) => vis.match.has(id)).length : 0;
    parts = [funnel, filterChip, traceChip(f.status, f.name, `· ${rel.up.size} upstream · ${rel.down.size} downstream`
      + (vis && rel.down.size ? ` (${matching} match the filter)` : '')), showAll];
  }
  // Redrawn only when it changed: the poll would restart the ticker.
  const host = $('#flow-focus');
  const html = h('div', null, parts).innerHTML;
  if (html === host.dataset.html) return;
  fill(host, parts);
  host.dataset.html = html;
  tickers(host);
}

// A ticker whose text doesn't fit scrolls: the text twice, moved left by one
// copy and around again, at a reading pace.
function tickers(root) {
  for (const t of root.querySelectorAll('.chip-ticker')) {
    const text = t.firstChild;
    const runs = !matchMedia('(prefers-reduced-motion: reduce)').matches && text.scrollWidth > t.clientWidth + 1;
    t.classList.toggle('run', runs);
    if (!runs) continue;
    const gap = 36;
    const w = text.scrollWidth;
    text.append(h('span', { class: 'chip-ticker-gap', 'aria-hidden': 'true' }), h('span', { 'aria-hidden': 'true' }, text.firstChild.textContent));
    t.style.setProperty('--shift', `${w + gap}px`);
    t.style.setProperty('--dur', `${((w + gap) / 32).toFixed(1)}s`);
  }
}

// How long it has been in its status: "for 39d 6h" after the badge (when
// that's known: a group's status comes from its contents).
function statusSince(m, size = '') {
  if (!m.since) return null;
  return h('span', { class: `status-since ${size}`, title: `${statusText(m)} since ${fmtTime(m.since)}` }, `for ${fmtFor(Date.now() - m.since)}`);
}

// Pause / resume, as a pause or play symbol.
function pauseButton(m, size = '') {
  const label = m.active ? `Pause monitoring ${m.name}` : `Resume monitoring ${m.name}`;
  return h('button', {
    class: `btn ${size} icon-only`,
    title: m.active ? 'Pause monitoring' : 'Resume monitoring',
    'aria-label': label,
    onclick: () => action(`monitors/${m.id}/${m.active ? 'pause' : 'resume'}`, m.active ? `Paused ${m.name}` : `Resumed ${m.name}`),
  }, actionIcon(m.active ? 'pause' : 'play', size ? 16 : 18));
}

const editButton = (m, size = '') => h('a', {
  class: `btn ${size} icon-only`,
  href: `#/monitor/${m.id}/edit`,
  title: 'Edit settings',
  'aria-label': `Edit ${m.name}`,
}, actionIcon('edit', size ? 16 : 18));

// A monitor's tags and, for admins, a + that opens a menu of every tag
// beside it (tick to add, untick to remove, or New tag). `pill(t)`: options
// for the monitor's own pills.
function tagLine(m, { cls, pill = () => ({}) }) {
  const own = tagsOf(m).map((t) => tagPill(t, pill(t)));
  if (!session.admin) return own.length ? h('div', { class: `tag-line ${cls}` }, own) : null;
  const key = `tags:${m.id}`;
  return h('div', { class: `tag-line ${cls}` },
    own,
    h('button', {
      class: `icon-btn tag-add${menuOpen(key) ? ' on' : ''}`,
      title: 'Add or remove tags',
      'aria-label': `Tags of ${m.name}`,
      'aria-haspopup': 'menu',
      'aria-expanded': String(menuOpen(key)),
      'data-menu': key,
      onclick: (e) => tagMenu(e.currentTarget, key, () => [state.byId.get(m.id)].filter(Boolean)),
    }, actionIcon('plus', 14)));
}

// ---- the tag menu --------------------------------------------------------------
// A small menu floating beside the button that opened it (a monitor's + or
// the selection's Tags): every tag with its state across `list()` (✓ all,
// n/N some), a click adds it to the rest or removes it from all. It lives on
// <body>, so the views redrawing under it on each poll don't touch it; it
// closes on a click elsewhere, Escape, scrolling, resizing or leaving the page.

let menu = null; // { key, el, anchor, paint }

const menuOpen = (key) => menu?.key === key;

function closeMenu() {
  if (!menu) return;
  menu.el.remove();
  for (const b of document.querySelectorAll(`[data-menu="${CSS.escape(menu.key)}"]`)) {
    b.classList.remove('on');
    b.setAttribute('aria-expanded', 'false');
  }
  menu = null;
}

// `list()`: the monitors it applies to, read afresh each time it's drawn.
function tagMenu(anchor, key, list) {
  if (menuOpen(key)) return closeMenu(); // its button again: close
  closeMenu();
  const el = h('div', { class: 'tag-menu', role: 'menu' });
  const apply = async (t, remove) => {
    const ids = list().map((x) => x.id);
    if (!ids.length) return closeMenu();
    try {
      await api(`tags/${t.id}/apply`, { method: 'POST', body: { monitorIds: ids, downstream: false, remove } });
      await refresh();
      if (menuOpen(key)) paint();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  const paint = () => {
    const mons = list();
    // keep the keyboard on the same row when it's drawn again
    const focused = [...el.children].indexOf(document.activeElement);
    fill(el,
      state.tags.length ? null : h('p', { class: 'muted small tag-menu-empty' }, 'No tags yet.'),
      state.tags.map((t) => {
        const n = mons.filter((x) => x.tags.includes(t.id)).length;
        const all = mons.length > 0 && n === mons.length;
        return h('button', {
          type: 'button',
          class: `tag-menu-item${all ? ' on' : n ? ' some' : ''}`,
          role: 'menuitemcheckbox',
          'aria-checked': all ? 'true' : n ? 'mixed' : 'false',
          style: { '--tag': t.color },
          title: all ? `Remove ${t.name}` : `Add ${t.name}`,
          onclick: () => apply(t, all),
        },
        h('span', { class: 'tag-menu-check', 'aria-hidden': 'true' }, all ? '✓' : n ? '–' : ''),
        h('span', { class: 'tag-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'tag-menu-name' }, t.name),
        n && !all ? h('span', { class: 'tag-menu-count' }, `${n}/${mons.length}`) : null);
      }),
      h('button', {
        type: 'button',
        class: 'tag-menu-item tag-menu-new',
        role: 'menuitem',
        onclick: () => newTagDialog(state.tags, (tag) => apply(tag, false)),
      }, h('span', { class: 'tag-menu-check', 'aria-hidden': 'true' }, '+'), h('span', { class: 'tag-menu-name' }, 'New tag…')));
    if (focused >= 0) el.children[focused]?.focus({ preventScroll: true });
  };
  paint();
  document.body.append(el);
  menu = { key, el, anchor, paint };
  for (const b of document.querySelectorAll(`[data-menu="${CSS.escape(key)}"]`)) {
    b.classList.add('on');
    b.setAttribute('aria-expanded', 'true');
  }
  placeMenu(el, anchor.getBoundingClientRect());
  el.querySelector('button')?.focus({ preventScroll: true });
}

// Below the button, its left edge on the button's (or right-aligned when
// that runs off screen); above it when there's no room below.
function placeMenu(el, r) {
  const gap = 6;
  const pad = 8;
  const { width, height } = el.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  let left = r.left;
  if (left + width > vw - pad) left = Math.max(pad, r.right - width);
  let top = r.bottom + gap;
  if (top + height > vh - pad && r.top - gap - height >= pad) top = r.top - gap - height;
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(Math.max(pad, top))}px`;
}

// A click outside it (but not on its own button, which toggles it, or in a
// dialog it opened) closes it; so do Escape, scrolling elsewhere and resizing.
document.addEventListener('pointerdown', (e) => {
  if (!menu || menu.el.contains(e.target) || e.target.closest?.(`[data-menu="${CSS.escape(menu.key)}"], .modal-back, .toasts`)) return;
  closeMenu();
}, true);
// Escape closes just the menu (not the details panel under it too).
document.addEventListener('keydown', (e) => {
  if (menu && e.key === 'Escape') {
    e.stopImmediatePropagation();
    const back = document.querySelector(`[data-menu="${CSS.escape(menu.key)}"]`);
    closeMenu();
    back?.focus();
  }
}, true);
document.addEventListener('scroll', (e) => {
  if (menu && !menu.el.contains(e.target)) closeMenu();
}, true);
window.addEventListener('resize', () => closeMenu());

// The source that supplies `m` (a Zabbix host's server, a Home Assistant
// entity's instance), with its mark: "Supplied by [Zabbix] source". `link`
// makes the source's chip (a button in Flows, a link on the page).
const SOURCE_KIND = { zabbix: 'Zabbix', homeassistant: 'Home Assistant' };
function suppliedBy(m, link) {
  const src = m.suppliedBy == null ? null : state.byId.get(m.suppliedBy);
  if (!src) return null;
  return h('div', { class: `supplied-by${m.unsupplied ? ' cut' : ''}`, title: `${src.name} (${SOURCE_KIND[src.sourceServer] ?? 'a source'}) supplies it: when ${src.name} is down, it shows as Source down without blocking what’s under it` },
    'Supplied by ', link(src, [blobMark(src.sourceServer, 16), src.name]), ' source');
}
// What the source monitor `m` supplies, closest names first.
const suppliedOf = (m) => (m.sourceServer ? state.monitors.filter((x) => x.suppliedBy === m.id).sort(byName) : []);

function renderInfo() {
  const box = $('#flow-info');
  const m = state.byId.get(ui.info);
  $('#falls-body').classList.toggle('with-info', Boolean(m));
  box.hidden = !m;
  if (!m) return fill(box);

  const rel = lineage(state.monitors, m.id);
  // closest first
  const ordered = (dist) => [...dist].map(([id, d]) => [state.byId.get(id), d]).filter(([x]) => x)
    .sort((a, b) => a[1] - b[1] || byName(a[0], b[0])).map(([x]) => x);
  const chips = (list, empty) => list.length
    ? h('div', { class: 'chips' }, list.map((x) => h('button', {
      type: 'button',
      class: 'chip link',
      title: `Focus on ${x.name}`,
      onclick: () => setFocus(x.id, x.id),
    }, h('span', { class: `dot ${x.status}` }), iconEl(x.icon, 14), x.name)))
    : h('p', { class: 'muted small' }, empty);
  const up = ordered(rel.up);
  const down = ordered(rel.down);
  const stat = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));

  fill(box,
    h('div', { class: 'info-head' },
      iconEl(m.icon, 30),
      h('div', { class: 'info-title' },
        h('h3', null, m.name),
        h('div', { class: 'target' }, TYPE_LABEL[m.type], m.target && m.type !== 'push' ? ` · ${m.target}` : '')),
      h('button', { class: 'icon-btn', 'aria-label': 'Close details', title: 'Close', onclick: () => setFocus(ui.focus, null) }, '×')),
    h('div', { class: 'info-status' },
      h('span', { class: `badge ${m.status}` }, statusText(m)),
      statusSince(m),
      m.type === 'group' ? null : h('span', { class: 'muted small' }, `checked ${fmtAgo(m.lastCheck)} · every ${m.interval}s`)),
    suppliedBy(m, (src, label) => h('button', { type: 'button', class: 'chip link', title: `Focus on ${src.name}`, onclick: () => setFocus(src.id, src.id) }, label)),
    m.msg ? h('p', { class: 'info-msg' }, m.msg) : null,
    // Near the top: the upstream and downstream lists below can get long.
    h('div', { class: 'info-actions' },
      m.type !== 'group' && session.admin ? h('button', { class: 'btn small', onclick: () => action(`monitors/${m.id}/check`, 'Checked') }, 'Check now') : null,
      session.admin ? [pauseButton(m, 'small'), editButton(m, 'small')] : null,
      h('a', { class: 'btn small primary', href: `#/monitor/${m.id}` }, 'Full details →')),
    m.description ? h('p', { class: 'muted small' }, m.description) : null,
    m.type === 'snmp' ? snmpSummary(m, snmpSnapshot(m.id, m.lastCheck, () => ui.info === m.id && renderInfo())) : null,
    m.type === 'zabbix' ? zabbixSummary(m, zabbixSnapshot(m.id, m.lastCheck, () => ui.info === m.id && renderInfo())) : null,
    m.type === 'http' ? httpSummary(m, snmpSnapshot(m.id, m.lastCheck, () => ui.info === m.id && renderInfo())) : null,
    m.sourceServer === 'homeassistant' ? haHostSummary(m, snmpSnapshot(m.id, m.lastCheck, () => ui.info === m.id && renderInfo())) : null,
    tagLine(m, { cls: 'info-tags' }),
    m.type === 'group' ? null : [
      h('dl', { class: 'info-stats' },
        stat('Response', fmtMs(m.ping)),
        stat('Avg · 24h', fmtMs(m.avgPing24)),
        stat('Uptime · 24h', fmtPct(m.uptime24))),
      heartbeatBar(m.beats, 30),
    ],
    m.sourceServer ? h('div', { class: 'info-rel' },
      h('h4', null, h('span', { class: 'rel-icon supply' }, blobMark(m.sourceServer, 14)), 'Supplies', h('span', { class: 'count' }, suppliedOf(m).length)),
      chips(suppliedOf(m), `Nothing yet. Add ${SOURCE_KIND[m.sourceServer] === 'Zabbix' ? 'hosts' : 'entities'} from it in Settings → Sources.`),
      suppliedOf(m).length ? h('p', { class: 'muted small' }, `When ${m.name} is down, these show as Source down, without blocking what’s under them.`) : null) : null,
    h('div', { class: 'info-rel' },
      h('h4', null, h('span', { class: 'rel-icon up' }, '↑'), 'Depends on', h('span', { class: 'count' }, up.length)),
      chips(up, 'Nothing. This is a top-level monitor.'),
      m.parents.length > 1 ? h('p', { class: 'muted small' }, m.parentMode === 'any' ? 'Blocked only when every parent is down.' : 'Blocked when any parent is down.') : null),
    h('div', { class: 'info-rel' },
      h('h4', null, h('span', { class: 'rel-icon down' }, '↓'), 'Feeds', h('span', { class: 'count' }, down.length)),
      chips(down, 'Nothing depends on this.')));
}

function eventTable(events, withName) {
  return h('div', { class: 'table-scroll' }, h('table', { class: 'events' },
    h('thead', null, h('tr', null, withName ? h('th', null, 'Monitor') : null, h('th', null, 'Status'), h('th', null, 'Time'), h('th', null, 'Message'))),
    h('tbody', null, events.map((e) => {
      const s = BEAT_STATUS[e.status];
      return h('tr', null,
        withName ? h('td', null, h('a', { href: `#/monitor/${e.monitorId}` }, e.name)) : null,
        h('td', null, h('span', { class: `badge ${s}` }, STATUS_LABEL[s])),
        h('td', { class: 'nowrap' }, fmtTime(e.time)),
        h('td', { class: 'msg' }, e.msg));
    }))));
}

// ---- monitor detail ---------------------------------------------------------

let detailCache = { id: null, at: 0, uptime: null, events: [], chartKey: '' };

async function renderDetail(id, isUpdate = false) {
  const m = state.byId.get(id);
  const main = $('#main');
  if (!m) {
    if (state.loaded) fill(main, h('div', { class: 'card' }, h('p', null, 'Monitor not found.'), h('a', { href: '#/' }, 'Back to Flows')));
    return;
  }
  if (detailCache.id !== id) detailCache = { id, at: 0, uptime: null, events: [], chartKey: '', watch: null, watchKey: '', readings: null };
  const stale = Date.now() - detailCache.at > 15000 || !isUpdate;

  let chartBox = main.querySelector('.detail .rt-box');
  if (!chartBox || !isUpdate) chartBox = h('div', { class: 'chart-box rt-box' });
  // The response chart zooms and pans (chart.js); the 1h…30d tabs are views
  // to jump to, lit while the chart shows exactly one of them.
  if (m.type !== 'group' && detailCache.zoom?.box !== chartBox) {
    const zoom = zoomableChart(chartBox, {
      view: { span: ui.chartHours * 3600000, end: null },
      load: (from, to) => api(`monitors/${id}/heartbeats?from=${Math.round(from)}${to == null ? '' : `&to=${Math.round(to)}`}`).catch(() => []),
      onView: () => paintChartTabs(),
    });
    detailCache.zoom = Object.assign(zoom, { box: chartBox });
  }

  const parents = m.parents.map((p) => state.byId.get(p)).filter(Boolean).sort(byName);
  const kids = children(m);
  const allDown = descendantsOf(m.id).size;
  const relChips = (list) => list.length
    ? h('div', { class: 'chips' }, list.map((x) => h('a', { class: 'chip link', href: `#/monitor/${x.id}` }, h('span', { class: `dot ${x.status}` }), x.name)))
    : h('p', { class: 'muted small' }, 'None');

  fill(main, h('div', { class: 'detail' },
    h('div', { class: 'detail-head' },
      h('div', null,
        h('div', { class: 'crumbs' }, parents.length
          ? parents.map((p, i) => [i ? ' · ' : '', h('a', { href: `#/monitor/${p.id}` }, p.name)]).flat().concat(' ↓')
          : 'Top level'),
        h('h1', null, iconEl(m.icon, 30), m.name, ' ', h('span', { class: `badge big ${m.status}` }, statusText(m)), statusSince(m, 'big')),
        h('div', { class: 'target' }, TYPE_LABEL[m.type], m.target && m.type !== 'push' ? ` · ${m.target}` : ''),
        suppliedBy(m, (src, label) => h('a', { class: 'chip link', href: `#/monitor/${src.id}` }, label)),
        tagLine(m, {
          cls: 'detail-tags',
          pill: (t) => ({
            title: `Show everything tagged ${t.name}`,
            onclick: () => {
              setTagFilter([t.id]);
              go('#/');
            },
          }),
        }),
        m.description ? h('p', { class: 'muted' }, m.description) : null),
      h('div', { class: 'actions' },
        h('button', {
          class: 'btn primary',
          title: 'Show what this depends on and what depends on it',
          onclick: () => go(`#/?focus=${id}`),
        }, 'Trace in Flows'),
        m.type !== 'group' && session.admin ? h('button', { class: 'btn', onclick: () => action(`monitors/${id}/check`, 'Checked') }, 'Check now') : null,
        session.admin ? [
        h('a', { class: 'btn', href: `#/add?parent=${id}` }, '+ Dependent'),
        pauseButton(m),
        editButton(m),
        h('button', {
          class: 'btn danger ghost icon-only',
          title: 'Delete',
          'aria-label': `Delete ${m.name}`,
          onclick: () => confirmDialog(`Delete ${m.name}?`, `Its heartbeat history will be deleted.${kids.length ? ` Its ${kids.length} dependent monitor(s) will move up a level.` : ''}`, 'Delete', async () => {
            await api(`monitors/${id}`, { method: 'DELETE' });
            toast(`Deleted ${m.name}`, 'success');
            go('#/');
            refresh();
          }),
        }, actionIcon('trash', 18))] : null)),

    m.status === 'blocked' ? h('div', { class: 'banner blocked' },
      h('strong', null, 'Not being checked. '), `${m.msg || 'Something upstream is down'}. It will be re-checked as soon as that recovers.`) : null,
    m.status === 'down' && allDown ? h('div', { class: 'banner down' },
      h('strong', null, `${m.msg || 'Down'}. `), `${allDown} downstream monitor${allDown === 1 ? ' is' : 's are'} on hold until this recovers.`) : null,

    m.type === 'group' ? null : h('div', { class: 'stat-row' },
      tile('Response', fmtMs(m.ping), 'latest'),
      tile('Avg response', fmtMs(detailCache.uptime?.day.avgPing), '24 hours'),
      tile('Uptime', fmtPct(detailCache.uptime?.day.uptime), '24 hours'),
      tile('Uptime', fmtPct(detailCache.uptime?.month.uptime), '30 days')),

    m.type === 'group' ? null : h('section', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', null, 'Heartbeats'),
        h('span', { class: 'muted small' }, `checked ${fmtAgo(m.lastCheck)} · every ${m.interval}s`)),
      heartbeatBar(m.beats, 40),
      m.msg ? h('p', { class: 'muted small last-msg' }, m.msg) : null),

    m.type === 'snmp' ? snmpSections(m, snmpSnapshot(m.id, m.lastCheck, () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true)), {
      showAll: ui.snmpAllIfs,
      onToggleAll: () => {
        ui.snmpAllIfs = !ui.snmpAllIfs;
        renderDetail(id, true);
      },
      editing: ui.snmpEdit && session.admin,
      onToggleEdit: () => {
        ui.snmpEdit = !ui.snmpEdit;
        renderDetail(id, true);
      },
      rerender: () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true),
      browseHref: `#/monitor/${id}/snmp`,
      watch: detailCache.watch,
    }) : null,

    m.type === 'zabbix' ? zabbixSections(m, zabbixSnapshot(m.id, m.lastCheck, () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true)), {
      itemsHref: `#/monitor/${id}/items`,
      watch: detailCache.watch,
      rerender: () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true),
    }) : null,

    m.type === 'http' ? httpSections(m, snmpSnapshot(m.id, m.lastCheck, () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true))) : null,
    m.sourceServer === 'homeassistant' ? haHostSections(m, snmpSnapshot(m.id, m.lastCheck, () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true)), {
      rerender: () => ui.route?.name === 'monitor' && ui.route.id === id && renderDetail(id, true),
    }) : null,

    m.type === 'group' ? null : h('section', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', null, 'Response time'),
        h('div', { class: 'tabs chart-tabs rt-tabs', role: 'group', 'aria-label': 'Show the last' })),
      chartBox),

    h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Hierarchy')),
      m.sourceServer ? h('div', { class: 'rel rel-supplies' },
        h('h4', null, h('span', { class: 'rel-icon supply' }, blobMark(m.sourceServer, 14)), 'Supplies', h('span', { class: 'count' }, suppliedOf(m).length)),
        relChips(suppliedOf(m)),
        h('p', { class: 'muted small' }, `What ${m.name} supplies isn’t under it: when it’s down, they show as Source down and its alert lists them, without blocking what’s under them.`)) : null,
      h('div', { class: 'rel-grid' },
        h('div', { class: 'rel' }, h('h4', null, h('span', { class: 'rel-icon up' }, '↑'), 'Parent monitors'), relChips(parents),
          parents.length > 1 ? h('p', { class: 'muted small' }, m.parentMode === 'any' ? 'Blocked only when every parent is down.' : 'Blocked when any parent is down.') : null),
        h('div', { class: 'rel' }, h('h4', null, h('span', { class: 'rel-icon down' }, '↓'), 'Dependent monitors'), relChips(kids),
          allDown > kids.length ? h('p', { class: 'muted small' }, `${allDown} monitors downstream in total.`) : null))),

    m.type === 'group' ? null : readingsCard(m, detailCache.readings, detailCache.watch, {
      onPick: (entry) => pickValueDialog({
        monitor: m,
        entry,
        navigate: go,
        onDone: () => {
          detailCache.watchKey = ''; // fetch what watches it again
          renderDetail(id, true);
        },
      }),
    }),

    h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Events')),
      h('div', { class: 'events-box' }, detailCache.events.length ? eventTable(detailCache.events, false) : h('p', { class: 'muted' }, 'No status changes yet.')))));

  // What problems read from it: again after every check.
  const watchKey = `${m.lastCheck}:${m.tags.join()}:${JSON.stringify(state.problems)}`;
  if (detailCache.watchKey !== watchKey && !stale) {
    detailCache.watchKey = watchKey;
    Promise.all([api(`monitors/${id}/problems`), m.type === 'group' ? null : api(`monitors/${id}/readings`)]).then(([list, readings]) => {
      if (ui.route?.id !== id || JSON.stringify([list, readings]) === JSON.stringify([detailCache.watch, detailCache.readings])) return;
      detailCache.watch = list;
      detailCache.readings = readings;
      renderDetail(id, true);
    }).catch(() => {});
  }
  if (stale) {
    detailCache.at = Date.now();
    detailCache.watchKey = watchKey;
    const [uptime, events, watch, readings] = await Promise.all([api(`monitors/${id}/uptime`), api(`monitors/${id}/events`), api(`monitors/${id}/problems`),
      m.type === 'group' ? null : api(`monitors/${id}/readings`)]).catch(() => [null, [], null, null]);
    if (ui.route?.id !== id) return;
    detailCache.watch = watch;
    detailCache.readings = readings;
    detailCache.uptime = uptime;
    detailCache.events = events;
    return renderDetail(id, true);
  }
  if (m.type !== 'group') {
    paintChartTabs();
    // following now: fetch the newest beats every 30s
    const tick = Math.floor(Date.now() / 30000);
    if (detailCache.zoomTick !== tick) {
      if (detailCache.zoomTick != null) detailCache.zoom.refresh();
      detailCache.zoomTick = tick;
    }
  }
}

const CHART_PRESETS = [1, 24, 168, 720]; // hours

// The tabs over the response chart: each jumps to the last N hours.
function paintChartTabs() {
  const box = document.querySelector('.detail .rt-tabs');
  const v = detailCache.zoom?.view;
  if (!box || !v) return;
  fill(box, CHART_PRESETS.map((hrs) => {
    const on = v.end == null && Math.abs(v.span - hrs * 3600000) < 1000;
    return h('button', {
      class: `tab${on ? ' on' : ''}`,
      'aria-pressed': String(on),
      title: `The last ${hrs < 24 ? `${hrs} hour${hrs === 1 ? '' : 's'}` : `${hrs / 24} day${hrs === 24 ? '' : 's'}`}`,
      onclick: () => {
        ui.chartHours = hrs;
        store('chartHours', hrs);
        detailCache.zoom.setView({ span: hrs * 3600000, end: null });
      },
    }, hrs < 24 ? `${hrs}h` : hrs === 24 ? '24h' : `${hrs / 24}d`);
  }));
}

function tile(label, value, sub) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-num' }, value), h('div', { class: 'stat-sub' }, sub));
}

async function action(path, done) {
  try {
    await api(path, { method: 'POST' });
    toast(done, 'success');
    refresh();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---- alerts log -------------------------------------------------------------

let paintUnresolved = null;
let refreshAlerts = null;

const ALERT_BADGE = {
  down: ['down', 'Alert'],
  up: ['up', 'Resolved'],
  resolved: ['up', 'Resolved'],
  test: ['up', 'Test'],
};

async function renderAlerts() {
  const list = await api('alerts');
  const openBox = h('div', { class: 'card open-card' });
  const listBox = h('div', { class: 'stack alerts-list' });
  paintUnresolved = unresolvedTable(openBox);
  fill($('#main'), h('div', { class: 'stack' },
    h('div', { class: 'page-head' }, h('h1', null, 'Unresolved'),
      h('p', { class: 'muted' }, 'Monitors that are down, and problems that are still open. Blocked monitors are listed in the alert of the one that\'s down.')),
    openBox,
    h('div', { class: 'page-head section-head' }, h('h2', null, 'Alerts sent'),
      h('p', { class: 'muted' }, 'One alert per root cause. Everything cut off downstream is listed in the body instead of alerting on its own.')),
    listBox));
  let shown = '';
  // again on every change, so new alerts and finished sends show up
  refreshAlerts = async () => {
    const fresh = await api('alerts').catch(() => null);
    if (fresh && listBox.isConnected) paint(fresh);
  };
  const paint = (alerts) => {
    const key = JSON.stringify(alerts);
    if (key === shown) return;
    shown = key;
    fill(listBox, alerts.length ? alerts.map(alertCard) : h('div', { class: 'card' }, h('p', { class: 'muted' }, 'No alerts yet. Calm waters.')));
  };
  paint(list);
  paintUnresolved(state);
}

function alertCard(a) {
  const [cls, label] = a.kind === 'problem' ? [`sev-${a.severity}`, SEVERITIES[a.severity]?.label ?? 'Problem'] : ALERT_BADGE[a.kind] ?? ['up', a.kind];
  // not `problem`: that class is the Problems page's cards
  return h('article', { class: `card alert ${a.kind === 'problem' ? `alert-problem sev-${a.severity}` : a.kind}` },
    h('div', { class: 'card-head' },
      h('h3', null, a.kind === 'problem' ? sevBadge(a.severity) : h('span', { class: `badge ${cls}` }, label), ' ', a.title),
      h('span', { class: 'muted small nowrap' }, fmtTime(a.time))),
    h('pre', { class: 'alert-body' }, a.message),
    h('div', { class: 'delivered' },
      a.delivered.length
        ? a.delivered.map((d) => (d.pending
          ? h('span', { class: 'chip sending', title: 'Sending (failed sends are tried again for a few minutes)' }, '… ', d.name)
          : h('span', { class: `chip ${d.ok ? 'ok' : 'fail'}`, title: d.error || (d.tries > 1 ? `Delivered on try ${d.tries}` : 'Delivered') }, d.ok ? '✓ ' : '✗ ', d.name)))
        : h('span', { class: 'muted small' }, 'Not sent: no notification rule matched')));
}

// ---- tags -------------------------------------------------------------------

async function renderTags(box) {
  const [tags, rules] = await Promise.all([api('tags'), api('rules')]);
  // Notification rules that pick monitors by this tag, by pill or by name in an expression.
  const rulesUsing = (t) => rules.filter((r) => r.tagIds.includes(t.id)
    || (r.tagExpr && parseTagExpr(r.tagExpr, tags.filter((x) => x.id !== t.id))?.error)).length;
  const reload = async () => {
    await refresh();
    if (ui.route?.name === 'settings' && ui.route.section === 'tags' && box.isConnected) renderTags(box);
  };
  const editor = (t) => {
    const save = async (patch) => {
      try {
        await api(`tags/${t.id}`, { method: 'PUT', body: { name: t.name, color: t.color, ...patch } });
      } catch (err) {
        toast(err.message, 'error');
      }
      reload();
    };
    return h('div', { class: 'tag-item' },
      h('div', { class: 'tag-item-name' },
        tagPill(t),
        h('input', {
          value: t.name,
          maxlength: 32,
          'aria-label': `Rename ${t.name}`,
          onchange: (e) => save({ name: e.target.value }),
          onkeydown: (e) => e.key === 'Enter' && e.target.blur(),
        })),
      h('div', { class: 'tag-item-look' },
        colorPicker(t.color, (c) => save({ color: c }), `Colour for ${t.name}`),
        h('button', {
          type: 'button',
          class: 'btn small tag-icon-btn',
          title: t.icon ? `Default icon for monitors tagged ${t.name}` : `Give monitors tagged ${t.name} a default icon`,
          onclick: () => tagIconDialog(t, reload),
        }, iconEl(tagIconView(t), 18), t.icon ? 'Icon' : '+ Icon')),
      h('div', { class: 'tag-item-meta' },
        t.count
          ? h('button', {
            class: 'btn small',
            title: `Show the monitors tagged ${t.name} in Flows`,
            onclick: () => {
              setTagFilter([t.id]);
              go('#/');
            },
          }, `${t.count} monitor${t.count === 1 ? '' : 's'} →`)
          : h('span', { class: 'muted small' }, 'Not on any monitor'),
        h('button', {
          class: 'btn small danger ghost',
          onclick: () => confirmDialog(`Delete ${t.name}?`,
            [t.count ? `It comes off ${t.count === 1 ? 'the 1 monitor' : `all ${t.count} monitors`} using it. The monitors themselves are not touched.` : 'No monitor uses it.',
              rulesUsing(t) ? ` ${rulesUsing(t) === 1 ? 'A notification rule picks' : `${rulesUsing(t)} notification rules pick`} monitors by it, so check Notifications afterwards: a rule left with none of its tags stops sending.` : ''].join(''),
            'Delete', async () => {
              await api(`tags/${t.id}`, { method: 'DELETE' });
              toast(`Deleted ${t.name}`, 'success');
              reload();
            }),
        }, 'Delete')));
  };
  if (box.ordering) return renderTagOrder(box, tags, reload);
  fill(box, h('div', { class: 'stack' },
    h('div', { class: 'page-head' },
      h('h1', null, 'Tags'),
      h('div', { class: 'page-actions' },
        tags.length > 1 ? h('button', {
          class: 'btn',
          title: 'Change the order of the tags. A monitor with several tags that have icons shows the first one’s.',
          onclick: () => {
            box.ordering = true;
            renderTagOrder(box, tags, reload);
          },
        }, 'Edit order') : null,
        h('button', { class: 'btn primary', onclick: () => newTagDialog(tags, reload) }, '+ New tag')),
      h('p', { class: 'muted' }, 'Group monitors across the hierarchy, by site, owner or anything else. Give a tag an icon to use it for every monitor that carries it. Filter by tag in the sidebar: pick several tags and choose whether a monitor needs any of them or all of them, or use Advanced for combinations like Switch & (Home | Cabin). To tag several monitors at once, select them: shift-click them in Flows or the monitor list, or shift-drag a box in Flows.')),
    tags.length
      ? h('div', { class: 'card tag-list' }, tags.map(editor))
      : h('div', { class: 'card' }, h('p', { class: 'muted' }, 'No tags yet.'))));
}

// Edit order: drag the tags (or use the arrows) and save. The order decides
// which icon a monitor with several tags gets, and the order tags are listed in.
function renderTagOrder(box, tags, reload) {
  let order = [...tags];
  const list = h('ol', { class: 'card tag-order' });
  // While dragging, the row itself moves; the list is redrawn when it's dropped.
  const settle = () => {
    const byId = new Map(order.map((t) => [t.id, t]));
    order = [...list.children].map((li) => byId.get(Number(li.dataset.id)));
    paint();
  };
  const done = (save) => async () => {
    if (save) {
      try {
        await api('tags/order', { method: 'POST', body: { ids: order.map((t) => t.id) } });
        toast('Saved the tag order', 'success');
      } catch (err) {
        toast(err.message, 'error');
        return;
      }
    }
    box.ordering = false;
    reload();
  };
  const move = (i, j, focus) => {
    if (j < 0 || j >= order.length || i === j) return;
    order.splice(j, 0, ...order.splice(i, 1));
    paint();
    if (focus) list.children[j]?.querySelector(`.${focus}`)?.focus();
  };
  const paint = () => fill(list, order.map((t, i) => h('li', {
    class: 'tag-order-item',
    draggable: 'true',
    'data-id': t.id,
    ondragstart: (e) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', t.name);
      e.currentTarget.classList.add('dragging');
    },
    ondragend: settle,
    ondragover: (e) => {
      const dragged = list.querySelector('.dragging');
      if (!dragged) return;
      e.preventDefault();
      const li = e.currentTarget;
      if (li === dragged) return;
      const r = li.getBoundingClientRect();
      list.insertBefore(dragged, e.clientY < r.top + r.height / 2 ? li : li.nextSibling);
    },
    ondrop: (e) => e.preventDefault(),
  },
  h('span', { class: 'tag-order-grip', 'aria-hidden': 'true' }, '⠿'),
  h('span', { class: 'tag-order-n' }, i + 1),
  tagPill(t),
  t.icon ? iconEl(tagIconView(t), 18) : h('span', { class: 'muted small' }, 'no icon'),
  h('span', { class: 'tag-order-arrows' },
    h('button', { type: 'button', class: 'btn small ghost up', disabled: i === 0, 'aria-label': `Move ${t.name} up`, onclick: () => move(i, i - 1, 'up') }, '↑'),
    h('button', { type: 'button', class: 'btn small ghost down', disabled: i === order.length - 1, 'aria-label': `Move ${t.name} down`, onclick: () => move(i, i + 1, 'down') }, '↓')))));
  paint();
  fill(box, h('div', { class: 'stack' },
    h('div', { class: 'page-head' },
      h('h1', null, 'Tag order'),
      h('div', { class: 'page-actions' },
        h('button', { class: 'btn ghost', onclick: done(false) }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: done(true) }, 'Save order')),
      h('p', { class: 'muted' }, 'Drag the tags, or use the arrows. When a monitor has several tags with icons, it shows the icon of the one highest on this list (unless it has an icon of its own). Tags are listed in this order everywhere.')),
    list));
}

// The default icon for monitors with this tag that are left on automatic.
function tagIconDialog(t, onSaved) {
  const chooser = iconChooser({
    id: 'tag-icon',
    label: 'Default icon',
    spec: t.icon,
    modes: [['auto', 'No default icon'], ['builtin', 'Built-in'], ['emoji', 'Emoji'], ['url', 'Image URL'], ['upload', 'Upload']],
    current: t.icon === 'upload' ? tagIconView(t) : null,
    autoHelp: () => 'Monitors with this tag keep their usual automatic icon.',
  });
  modal(`Icon for ${t.name}`, h('div', { class: 'stack-sm' },
    h('p', { class: 'muted small' }, `Monitors tagged ${t.name} show this icon unless they have an icon of their own. It also replaces their automatic icon (such as a website’s favicon). With several tags, the one highest in the tag order (Tags → Edit order) that has an icon is used.`),
    chooser.el),
  [{
    label: 'Save',
    onClick: async () => {
      const problem = chooser.problem();
      if (problem) {
        toast(problem, 'error');
        return false;
      }
      try {
        await api(`tags/${t.id}`, { method: 'PUT', body: { name: t.name, color: t.color, icon: chooser.spec(), iconData: chooser.data() ?? undefined } });
        toast(`Saved the icon for ${t.name}`, 'success');
        await onSaved();
      } catch (err) {
        toast(err.message, 'error');
        return false;
      }
    },
  }]);
}

// ---- settings ---------------------------------------------------------------

// ---- settings ------------------------------------------------------------------
// Settings has sections, listed where the monitor list usually is (on phones,
// as tabs above the page). New kinds of settings get a section here.

// `admin`: only admins see the section (viewers have just Account).
const SETTINGS = [
  { id: 'general', admin: true, label: 'General', note: 'History, address, version', icon: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4', render: (box) => renderGeneral(box) },
  { id: 'sources', admin: true, label: 'Sources', note: 'Local, Home Assistant, Zabbix', icon: 'M19.1 18.1C14.7 21.1 10.6 20.1 8.3 19.6C5.1 18.8.4 14.6 4.9 8.4C10.8.2 17 5.9 17.6 6.4C18.3 7 23.8 14.9 19.1 18.1zM12 15.4a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2z', render: (box) => renderSources(box, { state, navigate: go }) },
  { id: 'problems', admin: true, label: 'Problem definitions', note: 'What counts as a problem', icon: 'M12 3.5 2.5 20h19zM12 10v4.5M12 17.5h.01', render: (box) => renderProblemDefinitions(box, { state }) },
  { id: 'notifications', admin: true, label: 'Notifications', note: 'Rules and channels', icon: 'M21 3 3 10.5l7 3 3 7.5zM10 13.5 21 3', render: (box) => renderNotifications(box, { state }) },
  { id: 'tags', admin: true, label: 'Tags', note: 'Names, colours, icons', icon: 'M3.5 12.5V4h8.5l8.5 8.5-8 8zM8 7v3M6.5 8.5h3', render: (box) => renderTags(box) },
  { id: 'users', admin: true, label: 'Users', note: 'Accounts, what they see, SSO', icon: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.5-3.5 3-5.5 6.5-5.5s6 2 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14.8c2 .7 3.2 2.5 3.5 5.2', render: (box) => renderUsers(box, { state }) },
  { id: 'import', admin: true, label: 'Import & export', note: 'Monitors as a CSV file', icon: 'M12 3v11M7.5 9.5 12 14l4.5-4.5M4 15v4.5h16V15', render: (box) => fill(box, h('div', { class: 'stack' }, h('div', { class: 'page-head' }, h('h1', null, 'Import & export')), csvCard())) },
  { id: 'mibs', admin: true, label: 'MIB library', note: 'Names for SNMP values', icon: 'M6 4h10.5A2.5 2.5 0 0 1 19 6.5V20H8.5A2.5 2.5 0 0 1 6 17.5zM6 17.5A2.5 2.5 0 0 1 8.5 15H19', render: (box) => fill(box, h('div', { class: 'stack' }, h('div', { class: 'page-head' }, h('h1', null, 'MIB library')), mibLibraryCard())) },
  { id: 'account', label: 'Account', note: 'You, sign-ins, push notifications', icon: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.7-4 3.6-6.5 7.5-6.5s6.8 2.5 7.5 6.5', render: (box) => renderAccount(box, { state }) },
];
const settingsHref = (id) => (id === 'general' ? '#/settings' : `#/settings/${id}`);
const settingsIcon = (d) => svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('path', { d }));

// Phones: the sections as tabs (the left column is the monitor list's), and
// Actions, which has no place of its own in the tab bar.
function settingsTabs(curId) {
  const sections = SETTINGS.filter((s) => session.admin || !s.admin);
  const tab = (id, href, label) => h('a', { class: id === curId ? 'on' : null, href, 'aria-current': id === curId ? 'page' : null }, label);
  return h('nav', { class: 'settings-tabs', 'aria-label': 'Settings sections' },
    sections.map((s) => tab(s.id, settingsHref(s.id), s.label)),
    session.admin && tab('actions', '#/actions', 'Actions'));
}

async function renderSettings(section) {
  const sections = SETTINGS.filter((s) => session.admin || !s.admin);
  const cur = sections.find((s) => s.id === section) ?? sections[0];
  fill($('#settings-nav'), sections.map((s) => h('a', { class: `settings-link${s === cur ? ' on' : ''}`, href: settingsHref(s.id), 'aria-current': s === cur ? 'page' : null },
    settingsIcon(s.icon),
    h('span', { class: 'settings-link-text' }, h('span', null, s.label), h('span', { class: 'settings-link-note' }, s.note)))));
  const body = h('div', { class: 'settings-body' });
  fill($('#main'), h('div', { class: 'settings-page' }, settingsTabs(cur.id), body));
  $('.settings-tabs .on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  await cur.render(body);
}

async function renderGeneral(box) {
  const [settings, info, history] = await Promise.all([api('settings'), api('info'), api('settings/history')]);
  const retention = historySection(settings, history);
  const publicUrl = h('input', { id: 's-url', type: 'url', value: settings.publicUrl ?? '', placeholder: 'https://uk.example.com', autocomplete: 'off', spellcheck: false });
  fill(box, h('div', { class: 'stack' },
    h('div', { class: 'page-head' }, h('h1', null, 'General')),
    h('form', {
      class: 'card form',
      onsubmit: (e) => {
        e.preventDefault();
        const save = async () => {
          try {
            await api('settings', { method: 'PUT', body: { ...retention.values(), publicUrl: publicUrl.value } });
            toast('Saved', 'success');
            renderGeneral(box);
          } catch (err) {
            toast(err.message, 'error');
          }
        };
        if (retention.keepsLess()) confirmDialog('Thin resource history?', 'The new curve keeps less than the old one. Saving thins (or deletes) what is already kept to match it, and that can’t be undone.', 'Save and thin', save);
        else save();
      },
    },
    retention.el,
    h('h3', null, 'Address'),
    h('div', { class: 'field' }, h('label', { for: 's-url' }, 'Public address (optional)'), publicUrl,
      h('small', null, `Where people open Upstream Kuma${info.addon ? ' directly (the add-on\'s port or your proxy), since the sidebar is Home Assistant\'s' : ''}. Alerts that can carry a link (Google Chat, the webhook) link to the monitor there.`)),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save'))),
    h('div', { class: 'card' },
      h('h3', null, 'About'),
      h('p', null, `Upstream Kuma ${info.version}${info.addon ? ' · running as a Home Assistant add-on' : ' · standalone'}`),
      h('p', { class: 'muted' }, 'Monitors are checked top-down. When something fails, its parents are re-checked first, so you get one alert for the real cause listing everything downstream of it.'))));
}

const CSV_GUIDE = 'https://github.com/big-barlowe/upstream-kuma/blob/main/docs/csv.md';

const IMPORT_MODES = [
  ['add', 'Add every row as a new monitor', 'For a new install, or when the file only has new monitors.'],
  ['update', 'Update monitors with the same name', 'Edit monitors in bulk: export, change the file, import. Rows with new names are added.'],
  ['skip', 'Skip monitors that already exist', 'Only add the rows whose name isn’t taken yet.'],
];

function csvCard() {
  let text = null;
  let fileName = '';
  let mode = 'add';
  const result = h('div', { class: 'csv-result', 'aria-live': 'polite' });
  const fileInput = h('input', {
    type: 'file',
    id: 'csv-file',
    accept: '.csv,text/csv',
    onchange: async (e) => {
      const file = e.target.files[0];
      text = file ? await file.text() : null;
      fileName = file?.name ?? '';
      check();
    },
  });

  const issueList = (items, cls) => h('ul', { class: `csv-issues ${cls}` },
    items.slice(0, 50).map((i) => h('li', null, i.line ? h('span', { class: 'csv-line' }, `Line ${i.line}`) : null, i.message)),
    items.length > 50 ? h('li', { class: 'muted' }, `…and ${items.length - 50} more`) : null);
  const counts = (r, verbs) => [
    r.created && `${r.created} ${verbs[0]}`,
    r.updated && `${r.updated} ${verbs[1]}`,
    r.skipped && `${r.skipped} skipped`,
    r.tagsCreated && `${r.tagsCreated} new tag${r.tagsCreated === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ') || 'nothing to change';

  async function check() {
    if (!text) return fill(result);
    fill(result, h('p', { class: 'muted small' }, 'Checking…'));
    try {
      const r = await api('csv/import', { method: 'POST', body: { csv: text, mode, dryRun: true } });
      if (!r.ok) {
        return fill(result, h('div', { class: 'csv-box bad' },
          h('strong', null, `${fileName}: ${r.errors.length} problem${r.errors.length === 1 ? '' : 's'}. Nothing will be imported until they are fixed.`),
          issueList(r.errors, 'errors'),
          r.warnings.length ? [h('p', { class: 'small' }, 'Also:'), issueList(r.warnings, 'warnings')] : null));
      }
      fill(result, h('div', { class: 'csv-box ok' },
        h('strong', null, `${fileName}: ${counts(r, ['to add', 'to update'])}`),
        r.warnings.length ? issueList(r.warnings, 'warnings') : null,
        h('div', { class: 'form-actions' },
          h('button', { type: 'button', class: 'btn primary', disabled: !(r.created || r.updated), onclick: run }, 'Import'))));
    } catch (err) {
      fill(result, h('div', { class: 'csv-box bad' }, err.message));
    }
  }

  async function run() {
    try {
      const r = await api('csv/import', { method: 'POST', body: { csv: text, mode } });
      if (!r.applied) return check();
      toast(`Imported: ${counts(r, ['added', 'updated'])}`, 'success');
      fill(result, h('div', { class: 'csv-box ok' }, h('strong', null, `Done: ${counts(r, ['added', 'updated'])}.`), ' ', h('a', { href: '#/' }, 'See them in Flows →')));
      text = null;
      fileInput.value = '';
      refresh();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const reference = h('div', { class: 'table-scroll' }, h('p', { class: 'muted small' }, 'Loading…'));
  const loadReference = async () => {
    const cols = await api('csv/columns');
    const label = (types) => types.map((t) => TYPE_LABEL[t] ?? t).join(', ');
    fill(reference, h('table', { class: 'csv-columns' },
      h('thead', null, h('tr', null, h('th', null, 'Column'), h('th', null, 'Used by'), h('th', null, 'Values'), h('th', null, 'Notes'))),
      h('tbody', null, cols.map((c) => h('tr', null,
        h('td', null, h('code', null, c.name)),
        h('td', null, c.types ? label(c.types) : 'All',
          c.required ? h('div', { class: 'csv-req' }, !c.types || c.required.length === c.types.length ? 'required' : `required for ${label(c.required)}`) : null),
        h('td', null, c.values ? c.values.map((v) => h('code', { class: 'csv-val' }, v)) : null,
          c.def != null ? h('div', { class: 'muted small' }, 'default ', h('code', null, String(c.def))) : null),
        h('td', { class: 'csv-help' }, c.help ?? ''))))));
  };

  return h('section', { class: 'card csv-card' },
    h('h3', null, 'Import & export monitors'),
    h('p', { class: 'muted' }, 'Move monitors to another install, or edit many at once in a spreadsheet. Exports and imports use the same columns, so an exported file imports as it is: hierarchy, settings, tags and icons included. Notification channels and rules are not exported (channels hold passwords and tokens); set them up on the new install. Rules pick monitors by tag, so they apply to imported monitors straight away.'),
    h('div', { class: 'csv-downloads' },
      h('a', { class: 'btn primary', href: 'api/csv/export', download: '' }, 'Export all monitors (CSV)'),
      h('a', { class: 'btn', href: 'api/csv/template', download: '' }, 'Blank template'),
      h('a', { class: 'btn', href: 'api/csv/example', download: '' }, 'Example file')),
    h('h4', null, 'Import'),
    h('div', { class: 'field' }, h('label', { for: 'csv-file' }, 'CSV file'), fileInput),
    h('fieldset', { class: 'csv-modes' },
      h('legend', null, 'When a monitor with the same name already exists'),
      IMPORT_MODES.map(([value, title, help]) => h('label', { class: 'check' },
        h('input', {
          type: 'radio',
          name: 'csv-mode',
          value,
          checked: value === mode,
          onchange: () => {
            mode = value;
            check();
          },
        }),
        h('span', null, title, h('small', null, help))))),
    h('p', { class: 'help' }, 'Choosing a file only checks it. Nothing changes until you press Import, and a file with any problem imports nothing.'),
    result,
    h('details', { class: 'csv-ref', ontoggle: (e) => e.target.open && loadReference() },
      h('summary', null, 'Column reference'),
      h('p', { class: 'small' }, 'One row per monitor; the first row holds the column names. Only ', h('code', null, 'name'), ' is needed in every file, and columns can be in any order. ',
        'Lists (parents, tags) are separated by ', h('code', null, '|'), '. A column that is missing keeps the current value (or the default, for new monitors); a column that is there but blank means the default. ',
        h('a', { href: CSV_GUIDE, target: '_blank', rel: 'noopener' }, 'Full guide with examples on GitHub ↗')),
      reference));
}

// ---- routing ----------------------------------------------------------------

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function parseRoute() {
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(qs);
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'monitor' && parts[2] === 'edit') return { name: 'edit', id: Number(parts[1]) };
  if (parts[0] === 'monitor' && parts[2] === 'snmp') return { name: 'snmp', id: Number(parts[1]), pick: params.get('pick') ? Number(params.get('pick')) : null };
  if (parts[0] === 'monitor' && parts[2] === 'items') return { name: 'items', id: Number(parts[1]), pick: params.get('pick') ? Number(params.get('pick')) : null };
  if (parts[0] === 'monitor') return { name: 'monitor', id: Number(parts[1]) };
  if (parts[0] === 'add') return { name: 'add', parent: params.get('parent') ? Number(params.get('parent')) : null };
  if (parts[0] === 'alerts') return { name: 'alerts' };
  if (parts[0] === 'actions') return { name: 'actions' };
  if (parts[0] === 'settings') return { name: 'settings', section: parts[1] || 'general' };
  const num = (k) => (params.get(k) ? Number(params.get(k)) : null);
  return { name: 'dashboard', focus: params.get('focus') === SOURCE ? SOURCE : num('focus'), info: num('info') };
}

// Pages that moved into Settings (bookmarks, old links).
const MOVED = { '#/tags': '#/settings/tags', '#/notifications': '#/settings/notifications', '#/settings/zabbix': '#/settings/sources' };

async function route() {
  const moved = MOVED[location.hash.split('?')[0]];
  if (moved) return location.replace(moved);
  if (ui.popout) setPopout(null);
  ui.fallsFilter = false;
  closeMenu(); // a tag menu closes when you go elsewhere
  if (ui.exprOpen === 'falls') ui.exprOpen = false;
  ui.route = parseRoute();
  const r = ui.route;
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.route === (['monitor', 'edit', 'add', 'snmp', 'items'].includes(r.name) ? 'dashboard' : r.name)));
  document.body.classList.toggle('show-tree', r.name === 'dashboard' || r.name === 'settings');
  document.body.classList.toggle('on-settings', r.name === 'settings');
  document.body.classList.toggle('on-falls', r.name === 'dashboard');
  for (const t of document.querySelectorAll('.tabbar [data-route]')) {
    if (t.dataset.route === (r.name === 'actions' ? 'settings' : r.name)) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }
  // before the list, which highlights the monitor whose details are open
  if (r.name === 'dashboard') {
    ui.focus = r.focus;
    ui.info = r.info;
  }
  renderTree();
  window.scrollTo({ top: 0 });
  try {
    if (r.name === 'dashboard') await renderDashboard();
    else if (r.name === 'monitor') await renderDetail(r.id);
    else if (r.name === 'snmp') await renderSnmpBrowser($('#main'), state.byId.get(r.id), { pick: r.pick, navigate: go });
    else if (r.name === 'items') renderZabbixItems($('#main'), state.byId.get(r.id), { pick: r.pick, navigate: go, force: true });
    else if ((r.name === 'edit' || r.name === 'add') && !session.admin) fill($('#main'), h('div', { class: 'card' }, h('p', null, 'Only an admin can add or change monitors.'), h('a', { href: '#/' }, 'Back to Flows')));
    else if (r.name === 'edit') await renderMonitorForm($('#main'), { state, id: r.id, navigate: go });
    else if (r.name === 'add') await renderMonitorForm($('#main'), { state, presetParent: r.parent, navigate: go });
    else if (r.name === 'alerts') await renderAlerts();
    else if (r.name === 'actions' && !session.admin) fill($('#main'), h('div', { class: 'card' }, h('p', null, 'Only an admin can see and undo changes.')));
    else if (r.name === 'actions') {
      await renderActions($('#main'), { state, tabs: settingsTabs('actions'), afterChange: refresh });
      $('.settings-tabs .on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
    else if (r.name === 'settings') await renderSettings(r.section);
  } catch (err) {
    fill($('#main'), h('div', { class: 'card' }, h('p', null, `Something went wrong: ${err.message}`)));
  }
}

// ---- boot -------------------------------------------------------------------

$('#side-pop').addEventListener('click', () => setPopout(ui.popout === 'side' ? null : 'side'));
initSideResize();
setPopout(null);
initPhone();
$('#flow-toggle').addEventListener('click', () => {
  ui.flatList = !ui.flatList;
  store('flatList', ui.flatList);
  renderTree();
});
$('#edit-toggle').addEventListener('click', () => {
  ui.editMode = !ui.editMode;
  renderTree();
});
$('#search').addEventListener('input', (e) => {
  ui.search = e.target.value;
  renderTree();
});
window.addEventListener('hashchange', route);
// Flows' filter panel closes when you click elsewhere.
document.addEventListener('pointerdown', (e) => {
  if (ui.fallsFilter && !e.target.closest('#flow-filter-pop, .falls-filter-btn')) closeFallsFilter();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('.modal-back')) return;
  if (ui.exprOpen) return closeExprEditor();
  if (ui.fallsFilter) return closeFallsFilter();
  if (ui.selected.size) return setSelection([]);
  // Undo Flows' own state first, unless only the list is in view.
  if (ui.route?.name === 'dashboard' && ui.popout !== 'side') {
    if (ui.selectMode) {
      ui.selectMode = false;
      return renderDashboard(true);
    }
    if (ui.info != null) return setFocus(ui.focus, null);
    if (ui.focus != null) return setFocus(null, null);
  }
  if (ui.popout) setPopout(null);
});
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (ui.route?.name === 'monitor') {
      detailCache.zoom?.redraw();
      renderDetail(ui.route.id, true);
    }
  }, 250);
});

// Who is signed in decides what the page offers (a 401 goes to login.html).
session.me = await api('me');
document.body.classList.toggle('viewer', !session.admin);
// Web push: keep the service worker registered (it shows pushes), and go
// where a tapped notification points (sw.js posts it when the app is open).
if (session.me.via === 'session' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (typeof e.data?.open === 'string' && e.data.open.startsWith('#/')) location.hash = e.data.open;
  });
}
if (!session.admin) for (const el of document.querySelectorAll('#tab-settings span, .nav [data-route="settings"]')) el.textContent = 'Account';
await poll();
route();
