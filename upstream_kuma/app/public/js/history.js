// Settings → General → History retention: how long heartbeats are kept, and
// the curve resource history thins along (retention.js), drawn as a chart
// you shape: age across (log(1 + days)), resolution up (log %), points to
// drag, add and remove. The shaded steps are what is actually kept, so
// their area is the storage, and the estimate below adds it up for this
// deployment (GET api/settings/history).
import { h, svg, fill } from './util.js';
import { fmtBytes } from './snmp.js';
import {
  BUCKETS, MAX_DAYS, MAX_POINTS, PCT_MIN, DEFAULT_CURVE,
  bands, bucketFor, endDay, fmtBucket, fmtPct, losses, normalizeCurve, resolutionAt, roundDay, roundPct,
} from './retention.js';

const H = 250;
const M = { t: 14, r: 18, b: 30, l: 92 };
const X_TICKS = [[0, '0'], [1, '1 d'], [2, '2 d'], [7, '7 d'], [14, '14 d'], [30, '30 d'], [60, '60 d'], [90, '90 d'], [180, '180 d'], [365, '1 y']];
const LOG_SPAN = Math.log2(100 / PCT_MIN);
// A row's size beyond its data, table and indexes (measured: a heartbeat
// ~80 bytes + its message, a resource row ~90 + its JSON; a thinned value
// adds its min, max and count, ~18 bytes a label).
const BEAT_ROW = 80;
const RES_ROW = 90;
const THINNED_EXTRA = 18;

// Size when full, from the curve, the heartbeat days and the deployment.
export function estimate(curve, beatDays, info) {
  const beats = info.beatsPerDay * beatDays * (BEAT_ROW + (info.beatMsgBytes ?? 20));
  const dataBytes = info.resourceBytes ?? 40;
  const labels = info.resourceLabels ?? 3;
  let resources = 0;
  let full = 0;
  for (const every of info.resourceIntervals) {
    for (const b of bands(curve)) {
      const per = Math.max(b.minutes, every);
      const n = ((b.to - b.from) * 1440) / per;
      resources += n * (RES_ROW + dataBytes + (per > every ? labels * THINNED_EXTRA : 0));
    }
    full += ((endDay(curve) * 1440) / every) * (RES_ROW + dataBytes);
  }
  return { beats, resources, full, total: beats + resources };
}

// Whether `next` keeps less than `prev` anywhere (saving thins for good).
export function keepsLess(prev, next) {
  if (endDay(next) < endDay(prev)) return true;
  for (let i = 0; i <= 200; i++) {
    const d = Math.expm1((i / 200) * Math.log1p(Math.min(endDay(prev), endDay(next))));
    if (bucketFor(resolutionAt(next, d)) > bucketFor(resolutionAt(prev, d))) return true;
  }
  return false;
}

// The curve editor, read-only until setEditing(true, base): then points can
// be added, dragged and removed, with `base` (the saved curve) drawn dashed
// behind and what it keeps that the new curve doesn't in red. `onChange(curve)`
// after every edit. Returns { el, value(), set(curve), setEditing(on, base) }.
export function curveEditor(initial, onChange = () => {}) {
  let curve = initial.map((p) => ({ ...p }));
  let editing = false;
  let ghost = null; // the saved curve, while editing
  let W = 640;
  let drag = null; // { i, snap, pointerId }
  let focusI = null;
  let lastDown = null; // { i, t }: the last pointerdown on a point
  const plot = svg('svg', { class: 'ret-chart', height: H, role: 'group', 'aria-label': 'Resource history resolution by age' });
  const readout = h('div', { class: 'ret-readout muted small', 'aria-live': 'polite' });
  const legend = h('div', { class: 'ret-legend small', hidden: true },
    h('span', null, h('i', { class: 'ret-key saved' }), 'Saved curve'),
    h('span', null, h('i', { class: 'ret-key lost' }), 'Kept now, thinned or deleted by the new curve'));
  const el = h('div', { class: 'ret-editor' }, plot, legend, readout);

  const pw = () => W - M.l - M.r;
  const ph = () => H - M.t - M.b;
  const x = (day) => M.l + (Math.log1p(day) / Math.log1p(MAX_DAYS)) * pw();
  const y = (pct) => M.t + (Math.log2(100 / pct) / LOG_SPAN) * ph();
  const dayAt = (px) => Math.expm1(Math.min(1, Math.max(0, (px - M.l) / pw())) * Math.log1p(MAX_DAYS));
  const pctAt = (py) => {
    const f = Math.min(1, Math.max(0, (py - M.t) / ph()));
    const pct = 100 / 2 ** (f * LOG_SPAN);
    // a few pixels from a bucket's line snaps to it
    const k = Math.round(f * LOG_SPAN);
    return Math.abs(y(100 / 2 ** k) - py) < 6 ? 100 / 2 ** k : pct;
  };
  const point = (e) => {
    const r = plot.getBoundingClientRect();
    return { px: ((e.clientX - r.left) / r.width) * W, py: ((e.clientY - r.top) / r.height) * H };
  };
  const describe = (day, pct) => {
    if (pct <= 0) return `After ${fmtDay(endDay(curve))}: deleted.`;
    const m = bucketFor(pct);
    return `At ${fmtDay(day)} old: one value per ${fmtBucket(m)} (${fmtPct(100 / m)})`;
  };
  const changed = () => {
    paint();
    onChange(curve);
  };

  // Move point i to (day, pct), pushing the others from where they were
  // when the drag began, so the curve never gets finer with age.
  const place = (i, day, pct, snap = curve) => {
    const next = snap.map((p) => ({ ...p }));
    const lo = i === 0 ? 0 : next[i - 1].day + 0.1;
    const hi = i === 0 ? 0 : i === next.length - 1 ? MAX_DAYS : next[i + 1].day - 0.1;
    next[i] = { day: i === 0 ? 0 : roundDay(Math.min(hi, Math.max(lo, day))), pct: roundPct(Math.min(100, Math.max(PCT_MIN, pct))) };
    for (let j = i + 1; j < next.length; j++) next[j].pct = Math.min(next[j].pct, next[i].pct);
    for (let j = i - 1; j >= 0; j--) next[j].pct = Math.max(next[j].pct, next[i].pct);
    curve = next;
  };
  const remove = (i) => {
    if (i === 0 || curve.length <= 2) return;
    curve = curve.filter((_, j) => j !== i);
    focusI = null;
    changed();
  };

  function paint() {
    const keep = focusI; // replacing the points may blur the focused one
    const grid = svg('g', { class: 'ret-grid' });
    BUCKETS.forEach((m, k) => {
      const py = y(100 / m);
      grid.append(svg('line', { x1: M.l, x2: W - M.r, y1: py, y2: py, class: k % 2 ? 'minor' : null }));
      if (k % 2 === 0) grid.append(svg('text', { x: M.l - 8, y: py + 4, 'text-anchor': 'end' }, `${fmtPct(100 / m)} · ${fmtBucket(m)}`));
    });
    let lastLabel = -Infinity;
    for (const [d, label] of X_TICKS) {
      const px = x(d);
      grid.append(svg('line', { class: 'v', x1: px, x2: px, y1: M.t, y2: H - M.b }));
      if (px - lastLabel >= 34) {
        grid.append(svg('text', { x: px, y: H - 10, 'text-anchor': 'middle' }, label));
        lastLabel = px;
      }
    }
    // what is kept: steps down to the bottom
    const areaOf = (c) => {
      let d = `M${x(0)},${H - M.b}`;
      for (const b of bands(c)) d += `L${x(b.from)},${y(100 / b.minutes)}L${x(b.to)},${y(100 / b.minutes)}`;
      return `${d}L${x(endDay(c))},${H - M.b}Z`;
    };
    // the curve as drawn: straight between points on these axes
    const lineOf = (c) => c.map((p, i) => `${i ? 'L' : 'M'}${x(p.day).toFixed(1)},${y(p.pct).toFixed(1)}`).join('');
    const end = x(endDay(curve));
    const lost = ghost ? losses(ghost, curve).map((r) => svg('rect', {
      class: 'ret-lost',
      x: x(r.from), width: Math.max(1, x(r.to) - x(r.from)),
      y: y(r.top), height: (r.bottom == null ? H - M.b : y(r.bottom)) - y(r.top),
    })) : null;
    const nodes = !editing ? curve.map((p) => svg('circle', { class: 'ret-pin', cx: x(p.day).toFixed(1), cy: y(p.pct).toFixed(1), r: 3.5 })) : curve.map((p, i) => svg('g', {
      class: `ret-node${i === 0 ? ' first' : ''}${drag?.i === i ? ' dragging' : ''}`,
      tabindex: 0,
      role: 'slider',
      'aria-label': i === 0 ? 'Resolution of new history' : i === curve.length - 1 ? 'Last point: deleted after this' : `Point ${i + 1}`,
      'aria-valuetext': describe(p.day, p.pct),
      'data-i': i,
      transform: `translate(${x(p.day).toFixed(1)},${y(p.pct).toFixed(1)})`,
      onfocus: () => { focusI = i; fill(readout, describe(p.day, p.pct)); },
      onblur: () => { if (focusI === i) focusI = null; },
      onkeydown: (e) => keyMove(e, i),
    }, svg('circle', { class: 'hit', r: 13 }), svg('circle', { class: 'dot', r: 6 })));
    fill(plot,
      grid,
      svg('path', { class: 'ret-area', d: areaOf(curve) }),
      lost,
      ghost ? [svg('path', { class: 'ret-ghost-area', d: areaOf(ghost) }), svg('path', { class: 'ret-ghost-line', d: lineOf(ghost) })] : null,
      svg('line', { class: 'ret-end', x1: end, x2: end, y1: y(curve[curve.length - 1].pct), y2: H - M.b }),
      end < W - M.r - 60 ? svg('text', { class: 'ret-end-label', x: end + 6, y: H - M.b - 6 }, 'then deleted') : null,
      svg('path', { class: 'ret-line', d: lineOf(curve) }),
      nodes);
    plot.classList.toggle('locked', !editing);
    legend.hidden = !editing;
    plot.setAttribute('width', W);
    plot.setAttribute('viewBox', `0 0 ${W} ${H}`);
    if (keep != null && el.contains(document.activeElement) === false && document.activeElement !== document.body) return;
    if (keep != null) {
      focusI = keep;
      plot.querySelector(`.ret-node[data-i="${keep}"]`)?.focus({ preventScroll: true });
    }
  }

  function keyMove(e, i) {
    const p = curve[i];
    const k = Math.log2(100 / p.pct);
    const u = Math.log1p(p.day) / Math.log1p(MAX_DAYS);
    const step = e.shiftKey ? 0.05 : 0.01;
    let day = p.day;
    let pct = p.pct;
    if (e.key === 'ArrowUp') pct = 100 / 2 ** Math.max(0, Math.ceil(k - 1.001));
    else if (e.key === 'ArrowDown') pct = 100 / 2 ** Math.min(LOG_SPAN, Math.floor(k + 1.001));
    else if (e.key === 'ArrowLeft') day = Math.expm1(Math.max(0, u - step) * Math.log1p(MAX_DAYS));
    else if (e.key === 'ArrowRight') day = Math.expm1(Math.min(1, u + step) * Math.log1p(MAX_DAYS));
    else if (e.key === 'Delete' || e.key === 'Backspace') return (e.preventDefault(), remove(i));
    else return;
    e.preventDefault();
    focusI = i;
    place(i, day, pct);
    changed();
    fill(readout, describe(curve[i].day, curve[i].pct));
  }

  plot.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !editing) return;
    const { px, py } = point(e);
    const hitNode = e.target.closest('.ret-node');
    let i;
    if (hitNode) {
      i = Number(hitNode.dataset.i);
      // the points are redrawn on every change, so a double-click is two pointerdowns here
      const now = performance.now();
      if (lastDown && lastDown.i === i && now - lastDown.t < 400) {
        lastDown = null;
        e.preventDefault();
        return remove(i);
      }
      lastDown = { i, t: now };
    } else {
      if (px < M.l - 4 || px > W - M.r + 4 || py < M.t - 4 || py > H - M.b + 4) return;
      if (curve.length >= MAX_POINTS) return fill(readout, `At most ${MAX_POINTS} points.`);
      const day = dayAt(px);
      if (day <= 0.1 || curve.some((p) => Math.abs(x(p.day) - px) < 8)) return;
      // a new point, then dragged from where it was put
      i = curve.findIndex((p) => p.day > day);
      if (i < 0) i = curve.length;
      curve = [...curve.slice(0, i), { day: roundDay(day), pct: roundPct(pctAt(py)) }, ...curve.slice(i)];
      place(i, day, pctAt(py));
      changed();
    }
    e.preventDefault();
    focusI = i;
    drag = { i, snap: curve.map((p) => ({ ...p })), pointerId: e.pointerId };
    plot.setPointerCapture(e.pointerId);
    plot.classList.add('dragging');
    paint();
  });
  plot.addEventListener('pointermove', (e) => {
    const { px, py } = point(e);
    if (drag) {
      place(drag.i, dayAt(px), pctAt(py), drag.snap);
      changed();
      fill(readout, describe(curve[drag.i].day, curve[drag.i].pct));
      return;
    }
    if (px >= M.l && px <= W - M.r && py >= M.t && py <= H - M.b) {
      const day = dayAt(px);
      fill(readout, describe(day, resolutionAt(curve, day)));
    }
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    plot.classList.remove('dragging');
    paint();
  };
  plot.addEventListener('pointerup', end);
  plot.addEventListener('pointercancel', end);
  plot.addEventListener('pointerleave', () => { if (!drag) fill(readout, hint()); });

  const hint = () => (editing ? 'Click to add a point, drag one to move it, double-click it to remove it. Arrow keys move the focused point.' : 'Point at the chart to read it. Edit the curve to change it.');
  fill(readout, hint());
  new ResizeObserver(() => {
    const w = Math.max(320, Math.round(el.clientWidth));
    if (w !== W) {
      W = w;
      paint();
    }
  }).observe(el);
  paint();
  return {
    el,
    value: () => curve.map((p) => ({ ...p })),
    set(next) {
      curve = next.map((p) => ({ ...p }));
      changed();
    },
    setEditing(on, base = null) {
      editing = on;
      ghost = on && base ? base.map((p) => ({ ...p })) : null;
      drag = null;
      focusI = null;
      fill(readout, hint());
      paint();
    },
  };
}

const fmtDay = (d) => (d < 1 ? `${Math.round(d * 24)} h` : d < 10 && d % 1 ? `${d.toFixed(1)} d` : `${Math.round(d)} d`);

// The History retention part of the General form: heartbeat days, the
// curve and the estimate. `info` from api/settings/history.
export function historySection(settings, info) {
  const saved = normalizeSafe(settings.resourceHistory);
  const days = h('input', { id: 's-ret', type: 'number', min: 1, value: settings.retentionDays, oninput: () => paintEstimate() });
  const est = h('div', { class: 'ret-estimate' });
  const warn = h('p', { class: 'banner ret-warn', hidden: true }, 'Saving thins the history already kept to this curve. What it thins or deletes can’t be brought back.');
  const editor = curveEditor(saved, () => paintEstimate());
  const ctls = h('span', { class: 'ret-ctls' });
  const edit = (on) => {
    if (!on) editor.set(saved); // Cancel: back to what's saved
    editor.setEditing(on, saved);
    fill(ctls, on
      ? [h('button', { type: 'button', class: 'btn small', onclick: () => editor.set(DEFAULT_CURVE) }, 'Reset to default'),
        h('button', { type: 'button', class: 'btn small', onclick: () => edit(false) }, 'Cancel')]
      : h('button', { type: 'button', class: 'btn small', onclick: () => edit(true) }, 'Edit curve'));
  };
  edit(false);

  function paintEstimate() {
    const curve = editor.value();
    const beatDays = Math.max(1, Number(days.value) || 0);
    const e = estimate(curve, beatDays, info);
    const n = info.resourceIntervals.length;
    warn.hidden = !keepsLess(saved, curve);
    fill(est,
      h('div', { class: 'ret-total' }, h('span', { class: 'muted small' }, 'Estimated size when full'), h('strong', null, `≈ ${fmtBytes(e.total)}`)),
      h('dl', { class: 'ret-parts' },
        h('dt', null, 'Heartbeats'),
        h('dd', null, `≈ ${fmtBytes(e.beats)}`, h('span', { class: 'muted' }, ` · ${info.monitors} monitor${info.monitors === 1 ? '' : 's'}, ${Math.round(info.beatsPerDay).toLocaleString()} checks a day for ${beatDays} days`)),
        h('dt', null, 'Resource history'),
        h('dd', null, n ? [`≈ ${fmtBytes(e.resources)}`, h('span', { class: 'muted' }, ` · ${n} monitor${n === 1 ? '' : 's'}, ≈ ${fmtBytes(e.resources / n)} each for ${fmtDay(endDay(curve))} (${fmtBytes(e.full)} without thinning)`)]
          : h('span', { class: 'muted' }, 'none yet: SNMP devices and Zabbix hosts keep it'))),
      h('p', { class: 'muted small' }, `The database is ${fmtBytes(info.dbBytes)} now. Estimates assume today’s monitors and intervals.`));
  }
  paintEstimate();

  return {
    el: h('div', { class: 'ret-section' },
      h('h3', null, 'History retention'),
      h('div', { class: 'field' }, h('label', { for: 's-ret' }, 'Keep heartbeats for (days)'), days,
        h('small', null, 'Status, response times and events, every check. Uptime is counted from them.')),
      h('div', { class: 'field' },
        h('div', { class: 'ret-head' }, h('label', null, 'Resource history (CPU, memory, disks)'), ctls),
        h('small', null, 'How much detail is kept as it ages: 100% is a value every minute, 50% one every 2 minutes, and so on, each an average with its lowest and highest. The shaded steps are what’s kept; the last point is when it’s deleted.'),
        editor.el),
      warn,
      est),
    values: () => ({ retentionDays: Number(days.value), resourceHistory: editor.value() }),
    keepsLess: () => keepsLess(saved, editor.value()),
  };
}

function normalizeSafe(curve) {
  try {
    return normalizeCurve(curve);
  } catch {
    return DEFAULT_CURVE;
  }
}

