import { h, svg, BEAT_STATUS, STATUS_LABEL, fmtTime, fmtMs, fill } from './util.js';

// Row of heartbeat pills, newest on the right (like Uptime Kuma).
export function heartbeatBar(beats, slots = 40, { compact = false } = {}) {
  const list = beats.slice(-slots);
  const pad = Math.max(0, slots - list.length);
  return h('div', { class: `beats${compact ? ' compact' : ''}`, role: 'img', 'aria-label': `Last ${list.length} heartbeats` },
    Array.from({ length: pad }, () => h('span', { class: 'beat none' })),
    list.map(([time, status, ping]) => {
      const name = BEAT_STATUS[status];
      return h('span', { class: `beat ${name}`, title: `${fmtTime(time)} · ${STATUS_LABEL[name]}${ping != null ? ` · ${fmtMs(ping)}` : ''}` });
    }));
}

function niceStep(max, ticks = 4) {
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw) || mag * 10;
}

// Bucket raw beats so we draw at most ~one point per 2px.
function bucket(beats, start, end, buckets) {
  const size = (end - start) / buckets;
  const out = [];
  for (const b of beats) {
    const i = Math.min(buckets - 1, Math.floor((b.time - start) / size));
    const cur = (out[i] ||= { time: start + (i + 0.5) * size, sum: 0, n: 0, down: 0, blocked: 0, beats: 0, msg: '' });
    cur.beats++;
    if (b.status === 1 && b.ping != null) {
      cur.sum += b.ping;
      cur.n++;
    } else if (b.status === 0) {
      cur.down++;
      cur.msg = b.msg;
    } else if (b.status === 4) cur.blocked++;
  }
  return out.filter(Boolean).map((c) => ({
    time: c.time,
    ping: c.n ? c.sum / c.n : null,
    status: c.down ? 'down' : c.blocked && !c.n ? 'blocked' : c.n ? 'up' : 'pending',
    msg: c.msg,
    beats: c.beats,
  }));
}

const M = { t: 12, r: 12, b: 26, l: 48 }; // the plot's margins in the SVG
const ZOOM_HINT = `${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} + scroll to zoom · drag to move`;
const chartWidth = (container) => Math.max(280, container.clientWidth || 600);

// ---- the time axis ----------------------------------------------------------------
// Ticks sit on round local times (every 5 minutes, hour, 6 hours, midnight,
// Monday, the 1st), so they move with the line when it pans. The coarsest
// level whose ticks are at least TICK_PX apart is drawn in full; the next
// finer one fades in between them as you zoom in (and out as you zoom out),
// by how far apart its ticks are on screen.
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const TICK_PX = 110;
const TICK_LEVELS = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 'week', 'month'];
const levelMs = (l) => (l === 'week' ? 7 * DAY : l === 'month' ? 30 * DAY : l);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

function levelTicks(level, start, end) {
  const d = new Date(start);
  d.setHours(0, 0, 0, 0);
  if (level === 'month') d.setDate(1);
  if (level === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // back to Monday
  const out = [];
  for (let guard = 0; d.getTime() <= end && guard < 5000; guard++) {
    if (d.getTime() >= start) out.push(d.getTime());
    if (level === 'month') d.setMonth(d.getMonth() + 1);
    else if (level === 'week') d.setDate(d.getDate() + 7);
    else if (level === DAY) d.setDate(d.getDate() + 1);
    else d.setTime(d.getTime() + level);
  }
  return out;
}

function tickText(t, level) {
  const d = new Date(t);
  if (level === 'month') return d.toLocaleDateString([], { month: 'short', ...(d.getMonth() === 0 ? { year: 'numeric' } : {}) });
  // a day's ticks, and midnight among the hours: the date
  if (typeof level !== 'number' || level >= DAY || (d.getHours() === 0 && d.getMinutes() === 0)) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// [{ t, text, line, label }]: line and label are opacities (0–1).
function timeTicks(start, end, msPerPx) {
  let major = TICK_LEVELS.findIndex((l) => levelMs(l) / msPerPx >= TICK_PX);
  if (major < 0) major = TICK_LEVELS.length - 1;
  const out = new Map();
  const fine = major > 0 ? TICK_LEVELS[major - 1] : null;
  if (fine != null) {
    const px = levelMs(fine) / msPerPx;
    const line = clamp01((px - 30) / 50);
    const label = clamp01((px - 70) / 40);
    if (line > 0.02) for (const t of levelTicks(fine, start, end)) out.set(t, { t, text: tickText(t, fine), line, label });
  }
  for (const t of levelTicks(TICK_LEVELS[major], start, end)) out.set(t, { t, text: tickText(t, TICK_LEVELS[major]), line: 1, label: 1 });
  return [...out.values()];
}

// Time labels on round times, each with a faint line up to read it off.
function timeGrid(grid, x, { start, end, W, H }) {
  for (const tk of timeTicks(start, end, (end - start) / (W - M.l - M.r))) {
    const tx = x(tk.t);
    if (tx < M.l || tx > W - M.r) continue;
    grid.append(svg('line', { class: 'vgrid', x1: tx, x2: tx, y1: M.t, y2: H - M.b, opacity: tk.line < 1 ? tk.line.toFixed(2) : null }));
    // a label too near either end would run off the plot
    if (tk.label > 0.02 && tx > M.l + 24 && tx < W - M.r - 24) {
      grid.append(svg('text', { x: tx, y: H - 6, 'text-anchor': 'middle', opacity: tk.label < 1 ? tk.label.toFixed(2) : null }, tk.text));
    }
  }
}

/**
 * Response time from `start` to `end` (ms). One series, so no legend: the
 * card title names it. Down/blocked periods are shaded behind the line, and
 * a crosshair + tooltip follows the pointer.
 */
export function responseChart(container, beats, { start, end }) {
  const W = chartWidth(container);
  const H = 200;
  const nBuckets = Math.max(20, Math.floor((W - M.l - M.r) / 3));
  const pts = bucket(beats.filter((b) => b.time >= start && b.time <= end), start, end, nBuckets);
  const pings = pts.map((p) => p.ping).filter((v) => v != null);

  // no beats in this window: the axes, empty (you can still zoom and move)
  const step = niceStep(Math.max(10, ...pings) * 1.1);
  const yMax = Math.ceil((Math.max(10, ...pings) * 1.1) / step) * step;
  const x = (t) => M.l + ((t - start) / (end - start)) * (W - M.l - M.r);
  const y = (v) => M.t + (1 - v / yMax) * (H - M.t - M.b);
  const bw = Math.max(2, (W - M.l - M.r) / nBuckets);

  const grid = svg('g', { class: 'grid' });
  for (let v = 0; v <= yMax; v += step) {
    grid.append(
      svg('line', { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v) }),
      svg('text', { x: M.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, `${v}`));
  }
  grid.append(svg('text', { x: 4, y: M.t + 4, class: 'unit' }, 'ms'));
  timeGrid(grid, x, { start, end, W, H });

  const bands = svg('g', { class: 'bands' });
  for (const p of pts) {
    if (p.status === 'down' || p.status === 'blocked') {
      bands.append(svg('rect', { class: p.status, x: x(p.time) - bw / 2, y: M.t, width: bw, height: H - M.t - M.b }));
    }
  }

  // Break the line wherever there is no successful ping.
  let line = '';
  let area = '';
  let seg = [];
  const flush = () => {
    if (!seg.length) return;
    line += 'M' + seg.map((p) => `${x(p.time).toFixed(1)},${y(p.ping).toFixed(1)}`).join('L');
    area += `M${x(seg[0].time).toFixed(1)},${y(0)}` + seg.map((p) => `L${x(p.time).toFixed(1)},${y(p.ping).toFixed(1)}`).join('') + `L${x(seg[seg.length - 1].time).toFixed(1)},${y(0)}Z`;
    seg = [];
  };
  for (const p of pts) {
    if (p.ping == null) flush();
    else seg.push(p);
  }
  flush();

  const cross = svg('line', { class: 'crosshair', y1: M.t, y2: H - M.b, visibility: 'hidden' });
  const marker = svg('circle', { class: 'marker', r: 4.5, visibility: 'hidden' });
  const tip = h('div', { class: 'chart-tip', hidden: true });

  const chart = svg('svg', { class: 'response-chart', width: W, height: H, viewBox: `0 0 ${W} ${H}` },
    svg('defs', {},
      svg('linearGradient', { id: 'rt-fill', x1: 0, y1: 0, x2: 0, y2: 1 },
        svg('stop', { offset: '0%', 'stop-color': 'var(--water)', 'stop-opacity': 0.35 }),
        svg('stop', { offset: '100%', 'stop-color': 'var(--water)', 'stop-opacity': 0 }))),
    grid, bands,
    svg('path', { class: 'area', d: area }),
    svg('path', { class: 'line', d: line }),
    cross, marker,
    svg('rect', { class: 'hit', x: M.l, y: 0, width: W - M.l - M.r, height: H }));

  const hit = chart.lastChild;
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    marker.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  hit.addEventListener('pointerleave', hide);
  hit.addEventListener('pointermove', (e) => {
    const rect = chart.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    const t = start + ((px - M.l) / (W - M.l - M.r)) * (end - start);
    if (!pts.length) return hide();
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.time - t) < Math.abs(best.time - t)) best = p;
    const bx = x(best.time);
    cross.setAttribute('x1', bx);
    cross.setAttribute('x2', bx);
    cross.setAttribute('visibility', 'visible');
    if (best.ping != null) {
      marker.setAttribute('cx', bx);
      marker.setAttribute('cy', y(best.ping));
      marker.setAttribute('visibility', 'visible');
    } else marker.setAttribute('visibility', 'hidden');
    fill(tip, 
      h('div', { class: 'tip-time' }, fmtTime(best.time)),
      h('div', { class: 'tip-row' }, h('span', { class: `dot ${best.status}` }), STATUS_LABEL[best.status]),
      best.ping != null ? h('div', { class: 'tip-val' }, fmtMs(best.ping)) : null,
      best.msg ? h('div', { class: 'tip-msg' }, best.msg) : null);
    tip.hidden = false;
    const left = (bx / W) * rect.width;
    tip.style.left = `${Math.min(rect.width - 170, Math.max(0, left + 12))}px`;
  });

  fill(container, h('div', { class: 'chart-wrap' }, chart, tip, h('div', { class: 'chart-hint', 'aria-hidden': 'true' }, ZOOM_HINT)));
}

/**
 * A resource's history (% used, 0–100) from `start` to `end`: points
 * { time, value, min, max } (averages over a bucket; min–max shaded when a
 * bucket holds several samples). The line breaks where samples are missing.
 * Same axes, crosshair and tooltip as the response chart.
 */
export function percentChart(container, points, { start, end }) {
  const W = chartWidth(container);
  const H = 180;
  const pts = points.filter((p) => p.time >= start && p.time <= end && p.value != null);
  const x = (t) => M.l + ((t - start) / (end - start)) * (W - M.l - M.r);
  const y = (v) => M.t + (1 - Math.min(100, Math.max(0, v)) / 100) * (H - M.t - M.b);

  const grid = svg('g', { class: 'grid' });
  for (let v = 0; v <= 100; v += 25) {
    grid.append(
      svg('line', { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v) }),
      svg('text', { x: M.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, `${v}`));
  }
  grid.append(svg('text', { x: 4, y: M.t + 4, class: 'unit' }, '%'));
  timeGrid(grid, x, { start, end, W, H });

  // a gap of more than a couple of values (by how long each stands for:
  // thinned history stands for longer) breaks the line
  const segs = [];
  for (const p of pts) {
    const seg = segs[segs.length - 1];
    const prev = seg?.[seg.length - 1];
    if (prev && p.time - prev.time <= 2.5 * Math.max(prev.span ?? 60000, p.span ?? 60000)) seg.push(p);
    else segs.push([p]);
  }
  const at = (p, v) => `${x(p.time).toFixed(1)},${y(v).toFixed(1)}`;
  let line = '';
  let area = '';
  let band = '';
  for (const seg of segs) {
    line += 'M' + seg.map((p) => at(p, p.value)).join('L');
    area += `M${x(seg[0].time).toFixed(1)},${y(0)}L` + seg.map((p) => at(p, p.value)).join('L') + `L${x(seg[seg.length - 1].time).toFixed(1)},${y(0)}Z`;
    if (seg.some((p) => p.max > p.min)) band += 'M' + seg.map((p) => at(p, p.max ?? p.value)).join('L') + 'L' + [...seg].reverse().map((p) => at(p, p.min ?? p.value)).join('L') + 'Z';
  }
  // a single sample still shows, as a dot
  const dots = segs.filter((seg) => seg.length === 1).map(([p]) => svg('circle', { class: 'dot-pt', cx: x(p.time), cy: y(p.value), r: 2.5 }));

  const cross = svg('line', { class: 'crosshair', y1: M.t, y2: H - M.b, visibility: 'hidden' });
  const marker = svg('circle', { class: 'marker', r: 4.5, visibility: 'hidden' });
  const tip = h('div', { class: 'chart-tip', hidden: true });
  const chart = svg('svg', { class: 'response-chart percent-chart', width: W, height: H, viewBox: `0 0 ${W} ${H}` },
    svg('defs', {},
      svg('linearGradient', { id: 'rt-fill', x1: 0, y1: 0, x2: 0, y2: 1 },
        svg('stop', { offset: '0%', 'stop-color': 'var(--water)', 'stop-opacity': 0.35 }),
        svg('stop', { offset: '100%', 'stop-color': 'var(--water)', 'stop-opacity': 0 }))),
    grid,
    svg('path', { class: 'area', d: area }),
    band ? svg('path', { class: 'range', d: band }) : null,
    svg('path', { class: 'line', d: line }),
    dots,
    cross, marker,
    svg('rect', { class: 'hit', x: M.l, y: 0, width: W - M.l - M.r, height: H }));
  const hit = chart.lastChild;
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    marker.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  hit.addEventListener('pointerleave', hide);
  hit.addEventListener('pointermove', (e) => {
    if (!pts.length) return hide();
    const rect = chart.getBoundingClientRect();
    const t = start + ((((e.clientX - rect.left) / rect.width) * W - M.l) / (W - M.l - M.r)) * (end - start);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.time - t) < Math.abs(best.time - t)) best = p;
    const bx = x(best.time);
    for (const [k, v] of [['x1', bx], ['x2', bx], ['visibility', 'visible']]) cross.setAttribute(k, v);
    for (const [k, v] of [['cx', bx], ['cy', y(best.value)], ['visibility', 'visible']]) marker.setAttribute(k, v);
    const pct = (v) => `${Math.round(v * 10) / 10}%`;
    fill(tip,
      h('div', { class: 'tip-time' }, fmtTime(best.time)),
      h('div', { class: 'tip-val' }, pct(best.value)),
      best.max > best.min ? h('div', { class: 'tip-msg' }, `${pct(best.min)} – ${pct(best.max)} (average shown)`) : null);
    tip.hidden = false;
    tip.style.left = `${Math.min(rect.width - 170, Math.max(0, (bx / W) * rect.width + 12))}px`;
  });

  fill(container, h('div', { class: 'chart-wrap' }, chart, tip,
    pts.length ? null : h('div', { class: 'chart-empty muted small' }, 'Nothing kept for this time yet. History starts when it is first read.'),
    h('div', { class: 'chart-hint', 'aria-hidden': 'true' }, ZOOM_HINT)));
}

// ---- zooming ------------------------------------------------------------------
// The chart as a map of time, like Flows: ctrl/⌘ + scroll (a trackpad pinch)
// zooms around the pointer, dragging pans, and `setView` jumps (the 1h/24h/…
// buttons). A view is { span, end } in ms; end null = up to now, following
// it. It loads the beats the view needs, with half a view to spare either
// side, so small moves don't fetch.

const SPAN_MIN = 10 * 60000; // 10 minutes
const SPAN_MAX = 90 * 86400000; // the 90 days heartbeats are kept by default

// `load(from, to)`: the beats (or points) in that range (to null = until
// now), `draw(container, data, {start, end})` (default the response chart),
// `onView(view)` after every change. Returns { view, setView(view), refresh() }.
export function zoomableChart(container, { view, load, onView = () => {}, draw: paint = responseChart, maxSpan = SPAN_MAX }) {
  const SPAN = { min: SPAN_MIN, max: maxSpan };
  const st = { view: { ...view }, beats: [], have: null, timer: null, seq: 0 };
  const range = () => {
    const end = st.view.end ?? Date.now();
    return { start: end - st.view.span, end };
  };
  const draw = () => {
    if (st.have) paint(container, st.beats, range());
  };
  const fetchNow = async () => {
    const seq = ++st.seq;
    const now = Date.now();
    const { start, end } = range();
    const pad = st.view.span / 2;
    const from = Math.max(0, start - pad, now - SPAN.max);
    const to = st.view.end == null ? null : Math.min(now, end + pad);
    const beats = await load(from, to);
    if (seq !== st.seq) return; // a newer view asked since
    Object.assign(st, { beats, have: { from, to: to ?? now, live: to == null } });
    draw();
  };
  // fetch unless what's loaded covers the view; `soon`: wait for the gesture to settle
  const ensure = (soon) => {
    const { start, end } = range();
    const h = st.have;
    if (h && start >= h.from && (st.view.end == null ? h.live : end <= h.to)) return;
    clearTimeout(st.timer);
    st.timer = setTimeout(fetchNow, soon ? 200 : 0);
  };
  const set = (v, soon) => {
    const now = Date.now();
    const span = Math.min(SPAN.max, Math.max(SPAN.min, v.span));
    // the right edge at now (or past it) follows now again
    let end = v.end == null || v.end >= now - span * 0.005 ? null : v.end;
    if (end != null) end = Math.max(end, now - SPAN.max + span);
    st.view = { span, end };
    onView(st.view);
    draw();
    ensure(soon);
  };

  // pointer x (client px) → time, from the drawn SVG's size
  const timeAt = (clientX) => {
    const svgEl = container.querySelector('svg');
    const rect = (svgEl ?? container).getBoundingClientRect();
    const W = chartWidth(container);
    const px = ((clientX - rect.left) / rect.width) * W;
    const { start, end } = range();
    return start + ((px - M.l) / (W - M.l - M.r)) * (end - start);
  };
  const perPx = () => {
    const rect = (container.querySelector('svg') ?? container).getBoundingClientRect();
    const W = chartWidth(container);
    return (st.view.span / (W - M.l - M.r)) * (W / rect.width);
  };

  let hintTimer;
  const hint = () => {
    container.classList.add('show-hint');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => container.classList.remove('show-hint'), 1400);
  };
  container.addEventListener('wheel', (e) => {
    if (!st.have) return;
    if (!(e.ctrlKey || e.metaKey)) {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) hint();
      return; // the page scrolls
    }
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const k = Math.exp(dy * (Math.abs(dy) < 40 ? 0.012 : 0.002)); // as Flows: > 1 zooms out
    const { start } = range();
    const t = Math.max(start, Math.min(range().end, timeAt(e.clientX)));
    const span = Math.min(SPAN.max, Math.max(SPAN.min, st.view.span * k));
    const newStart = t - ((t - start) * span) / st.view.span;
    set({ span, end: newStart + span }, true);
  }, { passive: false });

  // drag to pan (the tooltip hides meanwhile)
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !st.have) return;
    const x0 = e.clientX;
    const end0 = range().end;
    const ms = perPx();
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 4) return;
      if (!moved) {
        moved = true;
        container.classList.add('panning');
        try {
          container.setPointerCapture(e.pointerId);
        } catch {
          // the pointer is gone already
        }
      }
      set({ span: st.view.span, end: end0 - dx * ms }, true);
    };
    const up = () => {
      container.removeEventListener('pointermove', move);
      container.removeEventListener('pointerup', up);
      container.removeEventListener('pointercancel', up);
      container.classList.remove('panning');
    };
    container.addEventListener('pointermove', move);
    container.addEventListener('pointerup', up);
    container.addEventListener('pointercancel', up);
  });

  ensure(false);
  return {
    get view() {
      return st.view;
    },
    setView: (v) => set(v, false),
    // `load` reads something else now: fetch again, keeping what's drawn until it arrives
    reload() {
      st.have = null;
      clearTimeout(st.timer);
      fetchNow();
    },
    // new beats: following now, fetch again; otherwise only redraw
    refresh() {
      if (st.view.end == null) fetchNow();
      else draw();
    },
    redraw: draw,
  };
}

