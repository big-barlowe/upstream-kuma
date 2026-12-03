// A resource's history under the Resources card (SNMP and Zabbix monitor
// pages): click CPU, memory or a disk to drop a chart down below the card,
// click it again (or ×) to put it away. Kept in resource_history by the
// engine (src/resources.js) at most once a minute; zooms and pans like the
// response chart. One open at a time; the same element survives the page's
// redraws, so the chart keeps its view.
import { h, api, fill, storage, store } from './util.js';
import { zoomableChart, percentChart } from './chart.js';
import { MAX_DAYS, DAY } from './retention.js';

const PRESETS = [[1, '1h'], [24, '24h'], [168, '7d'], [720, '30d']];
let open = null; // { id, key, el, zoom, tabs, tick }

export const resourceOpen = (id, key) => open?.id === id && open.key === key;

export function toggleResource(id, key, rerender) {
  if (resourceOpen(id, key)) open = null;
  else if (open?.id === id) {
    // another resource of the same monitor: the same panel and view, so
    // the page doesn't jump while it loads (the old line stays till then)
    open.key = key;
    fill(open.title, key);
    open.zoom.reload();
  } else open = panel(id, key, rerender);
  rerender();
}

// The attributes a Resources grid item (class `cls`) needs to open its
// chart: classes, title, click and keys.
export function resourceToggle(cls, id, key, rerender) {
  const on = resourceOpen(id, key);
  return {
    class: `${cls} res-link${on ? ' on' : ''}`,
    role: 'button',
    tabindex: 0,
    'aria-expanded': String(on),
    title: on ? 'Hide its history' : 'Show its history',
    onclick: () => toggleResource(id, key, rerender),
    onkeydown: (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      toggleResource(id, key, rerender);
    },
  };
}

function panel(id, key, rerender) {
  const box = h('div', { class: 'chart-box' });
  const tabs = h('div', { class: 'tabs chart-tabs', role: 'group', 'aria-label': 'Show the last' });
  const p = { id, key, tabs, title: h('span', null, key), tick: Math.floor(Date.now() / 60000) };
  p.zoom = zoomableChart(box, {
    view: { span: storage('resourceHours', 24) * 3600000, end: null },
    load: (from, to) => api(`monitors/${id}/resources?key=${encodeURIComponent(p.key)}&from=${Math.round(from)}${to == null ? '' : `&to=${Math.round(to)}`}`).catch(() => []),
    onView: () => paintTabs(p),
    draw: percentChart,
    maxSpan: MAX_DAYS * DAY,
  });
  p.el = h('div', { class: 'res-history' },
    h('div', { class: 'res-history-head' },
      h('h3', null, p.title, h('span', { class: 'muted small' }, ' · % used over time')),
      tabs,
      h('button', { type: 'button', class: 'btn small icon-only res-history-x', title: 'Hide the chart', 'aria-label': 'Hide the chart', onclick: () => { open = null; rerender(); } }, '×')),
    box);
  paintTabs(p);
  return p;
}

function paintTabs(p) {
  const v = p.zoom?.view;
  if (!v) return;
  fill(p.tabs, PRESETS.map(([hrs, label]) => {
    const on = v.end == null && Math.abs(v.span - hrs * 3600000) < 1000;
    return h('button', {
      type: 'button',
      class: `tab${on ? ' on' : ''}`,
      'aria-pressed': String(on),
      onclick: () => {
        store('resourceHours', hrs);
        p.zoom.setView({ span: hrs * 3600000, end: null });
      },
    }, label);
  }));
}

// The open chart for monitor `id` (or null), to put under its Resources
// grid. While it follows now it fetches the newest values once a minute.
export function resourcePanel(id) {
  if (open?.id !== id) return null;
  const tick = Math.floor(Date.now() / 60000);
  if (tick !== open.tick) {
    open.tick = tick;
    open.zoom.refresh();
  }
  return open.el;
}
