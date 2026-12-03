import { h, svg, statusText, TYPE_LABEL, fmtMs, fill } from './util.js';
import { iconSvg, BLOB, SIGNS } from './icons.js';

const NODE_W = 184;
const NODE_H = 56;
const TAGGED_H = 70; // every node gets a tag row once any shown node has tags
const SLOT_W = 204;
const LEVEL_H = 112;
const PAD = 28;
const SOURCE_H = 70;
const BADGE = { cx: 26, cy: 28, r: 15 };
// Groups stand for places (a site, a rack), so they are round and show just
// their icon, big (a logo on a light disc); the name shows on hover, keyboard
// focus or while traced, in a label under the circle.
const GROUP = { d: 92, image: 64, glyph: 46, label: 12.5, labelRoom: 30 }; // labelRoom: the name label under it (6 + 22) and a little air
const FONT_STACK = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
// A Zabbix server (a Zabbix monitor with no host) showing Zabbix's mark (its
// automatic icon) is that mark, warbling like the source and as big; its
// hosts flow out of it. Round, and labelled like a group.
const ZBX = { d: 64, inlet: 7 }; // inlet: streams run under the blob to this close to its middle
const isBlob = (m) => Boolean(m?.sourceServer) && m.icon?.kind === 'builtin' && m.icon.name === m.sourceServer;
const isRound = (m) => m?.type === 'group' || isBlob(m);
const roundD = (m) => (isBlob(m) ? ZBX.d : GROUP.d);
// A node's unscaled size.
const dims = (m, nodeH) => (isRound(m) ? { w: roundD(m), h: roundD(m), round: true } : { w: NODE_W, h: nodeH });
const TEXT_X = 50;
const TAG = { x: 12, y: 52, h: 13, pad: 5, gap: 4 };
const TAG_FONT = '600 9px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

const ZOOM = { min: 0.2, max: 2.5, step: 1.25 };
const FIT_MIN = 0.6; // fitting never shrinks below this; zoom out for the overview
const VIEW_MIN_H = 320;
const MAP_H = { min: 200, max: 4000 }; // dragged heights
// Zoomed out below `details`, the small text, tags, foam and ripples are left
// out (names stay). The water keeps flowing at every zoom.
const LOD = { details: 0.3, layer: 0.5 };
// ms: how long a drag of the list's edge pauses before the map re-fits (see the ResizeObserver)
const RESIZE_SETTLE = 150;
// Phones and tablets: below LOD.layer zoom the diagram's SVGs are made small
// instead of scaled down (see #show). Safari draws a layer at the screen's
// resolution whatever its scale, so a full-size diagram scaled down, all of it
// in view, was over a gigabyte and iOS killed the page.
const COARSE = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
// no hover: the details button always shows (style.css)
const HOVERLESS = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
// Downstream of a traced monitor: each step away is this much smaller.
const SHRINK = { step: 0.9, min: 0.65 };
const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const MOTION = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null; // asked every frame
const reducedMotion = () => Boolean(MOTION?.matches);

// Everything upstream and downstream of `id`, each with its distance in hops.
export function lineage(monitors, id) {
  const byId = new Map(monitors.map((m) => [m.id, m]));
  const walk = (key) => {
    const dist = new Map();
    let frontier = [id];
    for (let d = 1; frontier.length; d++) {
      const next = [];
      for (const x of frontier) {
        for (const y of byId.get(x)?.[key] ?? []) {
          if (y === id || dist.has(y)) continue;
          dist.set(y, d);
          next.push(y);
        }
      }
      frontier = next;
    }
    return dist;
  };
  return { up: walk('parents'), down: walk('children') };
}

// The focus id for the source itself: tracing it keeps every monitor and
// sizes each one by how far it is from the source, like a traced monitor's
// downstream.
export const SOURCE = 'source';

// Each monitor's distance from the source (1 for the top level), along the
// shortest path.
function fromSource(monitors) {
  const byId = new Map(monitors.map((m) => [m.id, m]));
  const dist = new Map();
  let frontier = monitors.filter((m) => !m.parents.some((p) => byId.has(p))).map((m) => m.id);
  for (const id of frontier) dist.set(id, 1);
  for (let d = 2; frontier.length; d++) {
    const next = [];
    for (const x of frontier) {
      for (const c of byId.get(x).children ?? []) {
        if (!byId.has(c) || dist.has(c)) continue;
        dist.set(c, d);
        next.push(c);
      }
    }
    frontier = next;
  }
  return { up: new Map(), down: dist };
}

// What both layouts share: each node's level (one below its deepest
// parent), its "primary" parent (that deepest one, so the hierarchy reads as
// a tidy tree; extra parents get secondary streams), and its slot: leaves
// numbered left to right, a parent in the middle of its children, a little
// space between the trees under different roots.
function structure(monitors) {
  const byId = new Map(monitors.map((m) => [m.id, m]));
  const level = new Map();
  const levelOf = (id) => {
    if (level.has(id)) return level.get(id);
    level.set(id, 0); // guard; the server rejects cycles
    const m = byId.get(id);
    const l = m.parents.length ? 1 + Math.max(...m.parents.map(levelOf)) : 0;
    level.set(id, l);
    return l;
  };
  monitors.forEach((m) => levelOf(m.id));

  const byName = (a, b) => byId.get(a).name.localeCompare(byId.get(b).name, undefined, { numeric: true });
  const primary = new Map();
  for (const m of monitors) {
    if (!m.parents.length) continue;
    const deepest = [...m.parents].sort((a, b) => level.get(b) - level.get(a) || byName(a, b))[0];
    primary.set(m.id, deepest);
  }
  const kids = new Map(monitors.map((m) => [m.id, []]));
  for (const [child, parent] of primary) kids.get(parent).push(child);
  for (const list of kids.values()) list.sort(byName);

  const slot = new Map();
  let next = 0;
  const place = (id) => {
    const k = kids.get(id);
    if (!k.length) {
      slot.set(id, next++);
      return;
    }
    k.forEach(place);
    slot.set(id, (slot.get(k[0]) + slot.get(k[k.length - 1])) / 2);
  };
  const roots = monitors.filter((m) => !m.parents.length).map((m) => m.id).sort(byName);
  roots.forEach((r, i) => {
    if (i) next += 0.25;
    place(r);
  });

  return { level, roots, kids, byName, slot, slots: Math.max(1, next) };
}

// Both layouts take `scaleOf(id)`, a monitor's size relative to a full card
// (smaller downstream of a traced monitor), and return each card's box
// `{x, y, w, h, s}`.

// The "waterfall": roots at the top, every child strictly below all of its
// parents, the source above the roots. A smaller card sits in the middle of
// its full-size cell.
function treeLayout(monitors, nodeH, scaleOf = () => 1) {
  const { level, roots, slot, slots } = structure(monitors);
  const pos = new Map();
  // Rows are as tall as their tallest node (round groups are taller than
  // cards), with the same gap between them.
  const maxLevel = Math.max(0, ...level.values());
  const rowH = Array(maxLevel + 1).fill(nodeH);
  for (const m of monitors) rowH[level.get(m.id)] = Math.max(rowH[level.get(m.id)], dims(m, nodeH).h);
  const mid = [];
  rowH.forEach((rh, l) => mid.push(l ? mid[l - 1] + rowH[l - 1] / 2 + LEVEL_H - nodeH + rh / 2 : PAD + SOURCE_H + rh / 2));
  for (const m of monitors) {
    const s = scaleOf(m.id);
    const d = dims(m, nodeH);
    const w = d.w * s;
    const h = d.h * s;
    pos.set(m.id, { x: PAD + slot.get(m.id) * SLOT_W + (NODE_W - w) / 2, y: mid[level.get(m.id)] - h / 2, w, h, s, round: d.round, blob: isBlob(m) });
  }
  const xs = roots.map((r) => pos.get(r).x + pos.get(r).w / 2);
  const source = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: PAD + 14 };
  return {
    pos,
    source,
    width: PAD * 2 + slots * SLOT_W - (SLOT_W - NODE_W),
    height: mid[maxLevel] + rowH[maxLevel] / 2 + PAD,
    // streams start at a card's bottom and end at its top; under Zabbix's
    // blob they run on in, nearly to its middle (the blob covers them)
    stream: (from, to) => {
      const toY = to.blob ? to.y + to.h / 2 - ZBX.inlet * to.s : to.y;
      return from
        ? curve(from.x + from.w / 2, from.blob ? from.y + from.h / 2 + ZBX.inlet * from.s : from.y + from.h, to.x + to.w / 2, toY)
        : curve(source.x, source.y + 10, to.x + to.w / 2, toY);
    },
  };
}

// Rings: the first monitor that branches (the core switch, say) in the
// middle, with the chain above it (WAN, firewall, ...) as a trunk feeding in
// from the top, and everything else spread around it. Each subtree keeps its
// own wedge, in the tree's order. A monitor's devices with nothing below them
// are stacked a few rows deep instead of along one long arc. Distances are
// flexible: each monitor sits just beyond its parent, pushed out only as far
// as it takes to clear what is already placed, so the shape stays compact
// rather than perfectly round. A small diagram opens downward as a fan.
// Room the source takes up (the warbling hole, HOLE.scale × node.svg's rim).
const HOLE_BOX = { w: 80, h: 80 };
const RING = { gap: NODE_H + 36, margin: 10, perSlot: (40 * Math.PI) / 180, top: (44 * Math.PI) / 180 };

function ringLayout(monitors, nodeH, scaleOf = () => 1) {
  const { level, roots, kids, byName } = structure(monitors);
  const monitorById = new Map(monitors.map((m) => [m.id, m]));

  // The trunk: from a lone root down to where it first branches.
  const trunk = [];
  let hub = null;
  if (roots.length === 1) {
    hub = roots[0];
    while (kids.get(hub).length === 1) {
      trunk.push(hub);
      hub = kids.get(hub)[0];
    }
  }

  // Slots (angles to be): leaves stacked in staggered rows, a parent in the
  // middle of its children, its stacked devices between its branches.
  const slot = new Map();
  const row = new Map();
  let next = 0;
  const place = (id) => {
    const k = kids.get(id);
    if (!k.length) {
      slot.set(id, next++);
      return;
    }
    const leaves = k.filter((c) => !kids.get(c).length);
    const branches = k.filter((c) => kids.get(c).length);
    const half = Math.ceil(branches.length / 2);
    branches.slice(0, half).forEach(place);
    if (leaves.length) {
      const rows = leaves.length < 4 ? 1 : Math.min(4, Math.ceil(Math.sqrt(leaves.length / 2)));
      const cols = Math.ceil(leaves.length / rows);
      const base = next;
      leaves.forEach((c, j) => {
        const r = Math.floor(j / cols);
        slot.set(c, base + (j % cols) + (r % 2 ? 0.5 : 0));
        row.set(c, r);
      });
      next += cols + (rows > 1 ? 0.5 : 0);
    }
    branches.slice(half).forEach(place);
    const ss = k.map((c) => slot.get(c));
    slot.set(id, (Math.min(...ss) + Math.max(...ss)) / 2);
  };
  const tops = hub != null ? kids.get(hub) : roots;
  tops.forEach((r, i) => {
    if (i && roots.length > 1) next += 0.25;
    place(r);
  });
  const slots = Math.max(1, next);
  // Something sits above the middle (the trunk, or the source): keep clear
  // of it at the top.
  const span = Math.min(2 * Math.PI - (hub != null ? RING.top : 0), slots * RING.perSlot);
  const angle = (id) => Math.PI / 2 + span * ((slot.get(id) + 0.5) / slots - 0.5);

  // Place: the middle and the trunk first, then outward level by level (and
  // stacked row by row), the middle of each level before its edges.
  const M = RING.margin * 2;
  // `below`: a group's name label hangs under its circle, so nothing may be
  // placed there (it shows on hover, and stays while the group is traced)
  const size = (id) => {
    const m = monitorById.get(id);
    const d = dims(m, nodeH);
    const s = scaleOf(id);
    return { w: d.w * s, h: d.h * s, below: isRound(m) ? GROUP.labelRoom * s : 0 };
  };
  const centre = new Map(); // centres and sizes
  const placed = []; // what to keep clear of: each node with its label
  const put = (id, c) => {
    centre.set(id, c);
    placed.push(c.below ? { x: c.x, y: c.y + c.below / 2, w: c.w, h: c.h + c.below } : c);
  };
  let top = null; // the highest of the hub and its trunk
  if (hub != null) {
    put(hub, top = { x: 0, y: 0, ...size(hub) });
    for (const id of [...trunk].reverse()) {
      const z = size(id);
      put(id, top = { x: 0, y: top.y - top.h / 2 - 42 - z.h / 2, ...z });
    }
  } else {
    placed.push({ x: 0, y: 0, w: NODE_W, h: nodeH }); // the source
  }
  const src = top ? { x: 0, y: top.y - top.h / 2 - 40 } : { x: 0, y: 0 };
  // The source above the hub (or its trunk) is in the way too: without this,
  // a hub that branches straight away (no trunk) gets a child drawn over it.
  if (hub != null) placed.push({ x: src.x, y: src.y, ...HOLE_BOX });
  const radius = new Map(hub != null ? [[hub, 0]] : []);
  const parentOf = new Map();
  for (const [id, k] of kids) for (const c of k) parentOf.set(c, id);
  const mid = (slots - 1) / 2;
  const order = monitors.map((m) => m.id).filter((id) => !centre.has(id))
    .sort((a, b) => level.get(a) + (row.get(a) ?? 0) - level.get(b) - (row.get(b) ?? 0) || Math.abs(slot.get(a) - mid) - Math.abs(slot.get(b) - mid) || byName(a, b));
  for (const id of order) {
    const u = { x: Math.cos(angle(id)), y: Math.sin(angle(id)) };
    const { w, h, below } = size(id);
    let r = (radius.get(parentOf.get(id)) ?? 0) + RING.gap * scaleOf(id);
    // its own label too: the box tested runs from its top to under the label
    const DX = (q) => (w + q.w) / 2 + M;
    const DY = (q) => (h + below + q.h) / 2 + M;
    for (let guard = 0; guard < 200; guard++) {
      const p = { x: r * u.x, y: r * u.y + below / 2 };
      const hits = placed.filter((q) => Math.abs(p.x - q.x) < DX(q) && Math.abs(p.y - q.y) < DY(q));
      if (!hits.length) break;
      // jump straight to where the ray leaves the furthest of them
      r = Math.max(...hits.map((q) => {
        const out = [];
        if (Math.abs(u.x) > 1e-6) out.push((q.x + DX(q)) / u.x, (q.x - DX(q)) / u.x);
        if (Math.abs(u.y) > 1e-6) out.push((q.y + DY(q) - below / 2) / u.y, (q.y - DY(q) - below / 2) / u.y);
        return Math.min(...out.filter((t) => t > r));
      })) + 0.5;
    }
    radius.set(id, r);
    put(id, { x: r * u.x, y: r * u.y, w, h, below });
  }

  // Shifted so everything (and the source) sits inside the padding.
  const cs = [...centre.values()];
  const minX = Math.min(src.x - 12, ...cs.map((c) => c.x - c.w / 2));
  const minY = Math.min(src.y - 12, ...cs.map((c) => c.y - c.h / 2));
  const maxX = Math.max(src.x + 12, ...cs.map((c) => c.x + c.w / 2));
  const maxY = Math.max(src.y + 12, ...cs.map((c) => c.y + c.h / 2 + (c.below ?? 0)));
  const dx = PAD - minX;
  const dy = PAD - minY;
  const pos = new Map([...centre].map(([id, c]) => [id, { x: c.x - c.w / 2 + dx, y: c.y - c.h / 2 + dy, w: c.w, h: c.h, s: scaleOf(id), round: isRound(monitorById.get(id)), blob: isBlob(monitorById.get(id)) }]));
  const source = { x: src.x + dx, y: src.y + dy };
  const middle = { x: dx, y: dy };
  // where streams are cut: a card's edge, or under Zabbix's blob, a small
  // circle in its middle (the blob covers the rest, as the source does)
  const box = (p) => {
    if (!p?.blob) return p && { x: p.x, y: p.y, w: p.w, h: p.h, round: p.round };
    const r = ZBX.inlet * p.s;
    return { x: p.x + p.w / 2 - r, y: p.y + p.h / 2 - r, w: 2 * r, h: 2 * r, round: true };
  };
  return {
    pos,
    source,
    centre: middle,
    width: maxX - minX + PAD * 2,
    height: maxY - minY + PAD * 2,
    stream: (from, to, seed) => river(middle, from ? { x: from.x + from.w / 2, y: from.y + from.h / 2 } : source, { x: to.x + to.w / 2, y: to.y + to.h / 2 }, box(from), box(to), seed),
  };
}

// A stream that winds outward around the middle (following the angle and
// the radius at the same time, so it bends with the rings) with a gentle
// meander, trimmed to start and end at the edges of the two cards.
function river(mid, a, b, fromBox, toBox, seed) {
  const pa = { r: Math.hypot(a.x - mid.x, a.y - mid.y), t: Math.atan2(a.y - mid.y, a.x - mid.x) };
  const pb = { r: Math.hypot(b.x - mid.x, b.y - mid.y), t: Math.atan2(b.y - mid.y, b.x - mid.x) };
  if (pa.r < 1) pa.t = pb.t;
  if (pb.r < 1) pb.t = pa.t;
  let dt = pb.t - pa.t;
  while (dt > Math.PI) dt -= 2 * Math.PI;
  while (dt < -Math.PI) dt += 2 * Math.PI;
  const along = (u) => {
    const r = pa.r + (pb.r - pa.r) * u;
    const t = pa.t + dt * u;
    return { x: mid.x + r * Math.cos(t), y: mid.y + r * Math.sin(t) };
  };
  // rough length, for the number of points and the size of the bends
  let len = 0;
  for (let i = 1, q = along(0); i <= 16; i++) {
    const p = along(i / 16);
    len += Math.hypot(p.x - q.x, p.y - q.y);
    q = p;
  }
  const n = Math.max(8, Math.ceil(len / 8));
  const amp = Math.min(16, len * 0.05) * (seed % 2 ? 1 : -1);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const p = along(u);
    const q = along(Math.min(1, u + 0.01));
    const o = along(Math.max(0, u - 0.01));
    const tx = q.x - o.x;
    const ty = q.y - o.y;
    const tl = Math.hypot(tx, ty) || 1;
    const off = amp * Math.sin(2 * Math.PI * u) * Math.sin(Math.PI * u);
    pts.push({ x: p.x - (ty / tl) * off, y: p.y + (tx / tl) * off });
  }
  const inside = (p, bx) => bx && within(p, bx, 1);
  let i0 = 0;
  while (i0 < pts.length - 2 && inside(pts[i0 + 1], fromBox)) i0++;
  let i1 = pts.length - 1;
  while (i1 > i0 + 1 && inside(pts[i1 - 1], toBox)) i1--;
  const kept = pts.slice(i0, i1 + 1);
  if (inside(kept[0], fromBox)) kept[0] = edgePoint(kept[0], kept[1], fromBox);
  if (inside(kept[kept.length - 1], toBox)) kept[kept.length - 1] = edgePoint(kept[kept.length - 1], kept[kept.length - 2], toBox);
  return kept.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('');
}

// Whether a point is inside a node's box (or its circle, for a group), give
// or take `slack`.
function within(p, b, slack = 0) {
  if (b.round) return Math.hypot(p.x - b.x - b.w / 2, p.y - b.y - b.h / 2) < b.w / 2 + slack;
  return p.x > b.x - slack && p.x < b.x + b.w + slack && p.y > b.y - slack && p.y < b.y + b.h + slack;
}

// Where the segment from `p` (inside the box) to `q` (outside) leaves it.
function edgePoint(p, q, b) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 12; i++) {
    const m = (lo + hi) / 2;
    const x = p.x + (q.x - p.x) * m;
    const y = p.y + (q.y - p.y) * m;
    if (within({ x, y }, b)) lo = m;
    else hi = m;
  }
  return { x: p.x + (q.x - p.x) * hi, y: p.y + (q.y - p.y) * hi };
}

export const LAYOUTS = {
  tree: { label: 'Tree', title: 'Tree: a waterfall, top to bottom' },
  rings: { label: 'Rings', title: 'Rings: levels in circles around the source, streams winding outward' },
};

// What a parent sends downstream: flowing water, a dry bed, or still water.
function streamState(m) {
  if (!m) return 'flow';
  if (m.type === 'group') return m.status === 'blocked' ? 'still' : 'flow';
  // its source is down: it can't be read, but what's under it still is
  if (m.unsupplied) return 'flow';
  if (m.status === 'down') return 'dry';
  if (m.status === 'blocked' || m.status === 'paused') return 'still';
  return 'flow';
}

function curve(x1, y1, x2, y2) {
  const ym = (y1 + y2) / 2;
  return `M${x1},${y1} C${x1},${ym} ${x2},${ym} ${x2},${y2}`;
}

const glowFilter = (id, region) => svg('filter', { id, ...region },
  svg('feGaussianBlur', { stdDeviation: 3.2, result: 'b' }),
  svg('feMerge', {}, svg('feMergeNode', { in: 'b' }), svg('feMergeNode', { in: 'SourceGraphic' })));

// Toggle icons: a little tree, and a node with others around it on a ring.
function layoutIcon(mode) {
  const icon = (...kids) => svg('svg', { class: 'layout-icon', viewBox: '0 0 18 18', width: 16, height: 16, 'aria-hidden': 'true' }, ...kids);
  if (mode === 'tree') {
    return icon(
      svg('path', { class: 'li-line', d: 'M9 5V8.5M3.5 13V10.5Q3.5 8.5 5.5 8.5H12.5Q14.5 8.5 14.5 10.5V13M9 8.5V13' }),
      svg('circle', { class: 'li-dot', cx: 9, cy: 3.2, r: 2.2 }),
      ...[3.5, 9, 14.5].map((cx) => svg('circle', { class: 'li-dot', cx, cy: 14.8, r: 2.2 })));
  }
  return icon(
    svg('circle', { class: 'li-line', cx: 9, cy: 9, r: 6.2 }),
    svg('circle', { class: 'li-dot', cx: 9, cy: 9, r: 2.4 }),
    ...[-90, 30, 150].map((d) => svg('circle', { class: 'li-dot', cx: 9 + 6.2 * Math.cos((d * Math.PI) / 180), cy: 9 + 6.2 * Math.sin((d * Math.PI) / 180), r: 2 })));
}

const iconKey = (i) => (i ? `${i.kind}:${i.src ?? i.name ?? i.value}:${i.color ?? ''}:${i.size ?? ''}` : '');

let measureCtx;
function textWidth(s, font = TAG_FONT) {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(s).width;
}

function fitText(s, width, font = TAG_FONT) {
  if (textWidth(s, font) <= width) return s;
  let n = s.length;
  while (n > 1 && textWidth(`${s.slice(0, n)}…`, font) > width) n--;
  return `${s.slice(0, n)}…`;
}

const SUB_FONT = '10.5px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const NAME_FONT = `600 13.5px ${FONT_STACK}`;
// Room for a card's name and subline (the subline leaves room for ⑂N).
const NAME_ROOM = NODE_W - TEXT_X - 12;
const subRoom = (multi) => NODE_W - TEXT_X - (multi ? 34 : 12);
// between the two copies (em spaces: SVG collapses ordinary ones); px per second
const MARQUEE = { gap: '\u2003·\u2003', speed: 32 };

// A card's name or subline that didn't fit scrolls in a loop while the card
// is hovered (or focused): only then, so nothing animates otherwise. `el`
// shows `fit` normally; scrolling it shows `full` twice, moving left by one
// copy and the gap, clipped to its room (the clip is on its parent <g>, so it
// stays put while the text moves). SMIL, not a CSS animation: that would put
// the text on a composited layer of its own, rastered apart from the card
// (a blurry, glowing look at Flows' zoom); this is drawn like the rest.
function marquee(el, full, fit, clip, font, on) {
  if (!on || full === fit || reducedMotion()) {
    if (el.textContent !== fit) el.textContent = fit; // drops the animation too
    el.parentNode?.removeAttribute('clip-path');
    return;
  }
  const text = `${full}${MARQUEE.gap}${full}`;
  if (el.textContent === text) return; // already scrolling this
  const shift = textWidth(`${full}${MARQUEE.gap}`, font);
  el.textContent = text;
  el.parentNode.setAttribute('clip-path', `url(#${clip})`);
  const anim = svg('animateTransform', {
    attributeName: 'transform', type: 'translate', from: '0 0', to: `${-shift} 0`,
    dur: `${(shift / MARQUEE.speed).toFixed(2)}s`, begin: 'indefinite', repeatCount: 'indefinite',
  });
  el.append(anim);
  anim.beginElement?.(); // from the start, not partway through the page's timeline
}

// A row of tag pills along the bottom of a node; whatever doesn't fit
// becomes "+N" (the node's tooltip lists every tag).
function tagRow(tags) {
  const g = svg('g', { class: 'node-tags' });
  const right = NODE_W - TAG.x;
  const pill = (x, label, color) => {
    const w = textWidth(label) + TAG.pad * 2;
    g.append(svg('g', { class: `tag${color ? '' : ' more'}`, style: color ? `--tag:${color}` : null },
      svg('rect', { x, y: TAG.y, width: w, height: TAG.h, rx: TAG.h / 2 }),
      svg('text', { x: x + w / 2, y: TAG.y + TAG.h / 2 + 0.5, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, label)));
    return x + w + TAG.gap;
  };
  let x = TAG.x;
  for (let i = 0; i < tags.length; i++) {
    const left = tags.length - i - 1;
    const reserve = left ? textWidth(`+${left}`) + TAG.pad * 2 + TAG.gap : 0;
    const room = right - x - reserve - TAG.pad * 2;
    if (textWidth(tags[i].name) <= room) {
      x = pill(x, tags[i].name, tags[i].color);
    } else if (i === 0 || room > 36) {
      x = pill(x, fitText(tags[i].name, room), tags[i].color);
    } else {
      pill(x, `+${left + 1}`, null);
      break;
    }
  }
  return g;
}

// A card's subline in full; #paint fits it to the card (and the hovered
// card scrolls what didn't fit).
function subline(m) {
  if (m.type === 'group') return `Group · ${m.children.length} inside`;
  if (m.status === 'blocked') return m.unsupplied ? `Source down${m.supplierName ? `: ${m.supplierName}` : ''}` : 'Blocked upstream';
  if (m.status === 'down') return m.msg || 'Down';
  if (m.status === 'paused') return 'Paused';
  if (m.type === 'minecraft' && /players/.test(m.msg)) return `${m.msg.split(' · ')[0]} · ${fmtMs(m.ping)}`;
  // SNMP: the values picked for the card (the check's message)
  if (m.type === 'snmp' && m.msg && m.msg !== 'SNMP OK') return m.msg;
  // Zabbix: CPU and memory, or its open problems (the check's message)
  if (m.type === 'zabbix' && m.msg) return m.msg;
  // Home Assistant: the entity's state
  if (m.type === 'ha_entity' && /^State: /.test(m.msg ?? '')) return `${m.msg.slice(7)} · ${fmtMs(m.ping)}`;
  return `${TYPE_LABEL[m.type]} · ${fmtMs(m.ping)}`;
}

// Callbacks: onSelect(id) when a node is clicked, onExpand(id) for its
// expand button, onClear() for a click on empty water, onToggle(id) for a
// shift/ctrl/⌘-click (or any click in select mode) and onMarquee(ids) with
// the new selection after shift-dragging a box.
//
// The diagram is a map: drag to pan, ctrl/⌘ + scroll or pinch to zoom.
// `view` ({k, x, y, h, key, auto}) holds the zoom and position; pass the
// same object to a new FlowView to keep them. While `auto`, the view fits
// the diagram, and it fits again whenever the focus or the set of shown
// monitors changes. `height` is a height the user dragged the map to (null =
// sized to the diagram).
// ---- the source: the hole everything flows from -------------------------

// docs/brand/node.svg: rim, water and core, centred on HOLE.c (in its own
// 205-unit box) and drawn HOLE.scale times that size.
const HOLE = { c: [104, 106], scale: 0.36, ...BLOB };

// Frames of a path whose edge warbles: every point (control points too, so
// the curves stay smooth) is pushed in or out from the centre by two waves
// running around it. One full turn of the phase, so the last frame is the first.
function warbleFrames(d, { amp, lobes: [k1, k2], dir = 1, frames = 12 }) {
  const [cx, cy] = HOLE.c;
  const nums = d.match(/-?\d*\.?\d+(?:e-?\d+)?/g).map(Number);
  const cmds = d.match(/[MCZ]/g);
  const out = [];
  for (let f = 0; f <= frames; f++) {
    const phase = (dir * 2 * Math.PI * f) / frames;
    const moved = [];
    for (let i = 0; i < nums.length; i += 2) {
      const dx = nums[i] - cx;
      const dy = nums[i + 1] - cy;
      const t = Math.atan2(dy, dx);
      const k = 1 + amp * (0.65 * Math.sin(k1 * t + phase) + 0.35 * Math.sin(k2 * t - 2 * phase));
      moved.push((cx + dx * k).toFixed(2), (cy + dy * k).toFixed(2));
    }
    // M x y, then C with three points each, then Z
    let j = 0;
    out.push(cmds.map((c) => {
      if (c === 'Z') return 'Z';
      const n = c === 'M' ? 2 : 6;
      const part = moved.slice(j, j + n);
      j += n;
      return `${c}${part.join(' ')}`;
    }).join(''));
  }
  return out.join(';');
}

const STILL = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
let holeFrames = null;

const holeWarble = () => (holeFrames ??= {
  rim: warbleFrames(HOLE.rim, { amp: 0.07, lobes: [3, 5] }),
  water: warbleFrames(HOLE.water, { amp: 0.06, lobes: [2, 4], dir: -1 }),
});
// SMIL, since CSS can't animate a path's shape everywhere; it's one element
const warble = (frames, dur) => (STILL ? null : svg('animate', { attributeName: 'd', values: frames, dur, repeatCount: 'indefinite' }));

// The source on its own, warbling, for the phone menu's middle button.
export function sourceMark() {
  const f = holeWarble();
  return svg('svg', { class: 'source-mark', viewBox: '18 20 172 172', 'aria-hidden': 'true' },
    svg('path', { class: 'hole-rim', d: HOLE.rim }, warble(f.rim, '7s')),
    svg('path', { class: 'hole-water', d: HOLE.water }, warble(f.water, '5s')),
    svg('path', { class: 'hole-core', d: HOLE.core }));
}

// The same in two layers, for streams to run between (the sign-in page):
// the rim under them, the water and core over them, in node.svg's units
// around `centre`, `box` wide.
export function sourceLayers() {
  const f = holeWarble();
  return {
    centre: HOLE.c,
    box: 172,
    rim: [svg('path', { class: 'hole-rim', d: HOLE.rim }, warble(f.rim, '7s'))],
    over: [svg('path', { class: 'hole-water', d: HOLE.water }, warble(f.water, '5s')), svg('path', { class: 'hole-core', d: HOLE.core })],
  };
}

// A source's mark (Zabbix's or Home Assistant's: node.svg's blob in its
// colours with its sign) for the node of a monitor watching that source
// itself (`sourceServer`), centred at c, c, at the source's size and
// warbling like it. Colours are CSS (.blob-<kind>).
function sourceBlob(c, kind) {
  const [cx, cy] = HOLE.c;
  const s = HOLE.scale;
  const f = holeWarble();
  // Two of the rim and water: warbling, and still and grey for when it's
  // down, blocked or paused (CSS shows one; nothing shown repaints).
  return svg('g', { class: `node-badge source-blob blob-${kind}`, transform: `translate(${c - cx * s} ${c - cy * s}) scale(${s})` },
    svg('g', { class: 'blob-live' },
      svg('path', { class: 'blob-rim', d: HOLE.rim }, warble(f.rim, '7s')),
      svg('path', { class: 'blob-water', d: HOLE.water }, warble(f.water, '5s'))),
    svg('g', { class: 'blob-dry' },
      svg('path', { class: 'blob-rim', d: HOLE.rim }),
      svg('path', { class: 'blob-water', d: HOLE.water })),
    svg('path', { class: 'blob-core', d: HOLE.core }),
    SIGNS[kind] ? svg('path', { class: 'blob-sign', d: SIGNS[kind] }) : null);
}

// The small mark of the source that supplies a card (a Zabbix host's,
// a Home Assistant entity's), on the corner of its icon: still, and warbling
// only while the card is pointed at, focused or traced (warble(on)).
const SUPPLY = { cx: BADGE.cx + 11, cy: BADGE.cy + 11, d: 15 };
function supplyBadge(kind, name) {
  const [cx, cy] = HOLE.c;
  const s = SUPPLY.d / 150; // the blob's outline is about 150 units across
  const rim = svg('path', { class: 'blob-rim', d: HOLE.rim });
  const water = svg('path', { class: 'blob-water', d: HOLE.water });
  const el = svg('g', { class: `supply-badge blob-${kind}`, transform: `translate(${SUPPLY.cx - cx * s} ${SUPPLY.cy - cy * s}) scale(${s})` },
    svg('title', {}, `Supplied by ${name}`),
    rim, water,
    svg('path', { class: 'blob-core', d: HOLE.core }),
    SIGNS[kind] ? svg('path', { class: 'blob-sign', d: SIGNS[kind] }) : null);
  let on = false;
  const warbleOn = (yes) => {
    if (yes === on || STILL) return;
    on = yes;
    if (!yes) {
      for (const a of el.querySelectorAll('animate')) a.remove();
      return;
    }
    const f = holeWarble();
    const a = [warble(f.rim, '7s'), warble(f.water, '5s')];
    rim.append(a[0]);
    water.append(a[1]);
    for (const x of a) x.beginElement?.();
  };
  return { el, warble: warbleOn };
}

function sourceHole(x, y, focused) {
  const [cx, cy] = HOLE.c;
  const s = HOLE.scale;
  const holeFrames = holeWarble();
  const at = { transform: `translate(${x - cx * s} ${y - cy * s}) scale(${s})` };
  // The rim goes under the streams and the water over them, so the streams
  // seem to come out of the water. Both are drawn in small SVGs of their own
  // (see #build); `hit`, an invisible circle in the diagram, takes the clicks.
  return {
    hit: svg('circle', {
      class: 'source-hit',
      cx: x,
      cy: y,
      r: 36,
      tabindex: 0,
      role: 'button',
      'aria-pressed': String(Boolean(focused)),
      'aria-label': focused ? 'Upstream Kuma, traced. Activate to show everything.' : 'Trace everything from the source, smaller the further downstream',
    }, svg('title', {}, focused ? 'Show everything' : 'Trace from the source')),
    under: svg('g', { class: `source source-rim${focused ? ' focused' : ''}`, ...at }, svg('path', { class: 'hole-rim', d: HOLE.rim }, warble(holeFrames.rim, '7s'))),
    over: svg('g', { class: `source${focused ? ' focused' : ''}`, ...at },
      svg('path', { class: 'hole-water', d: HOLE.water }, warble(holeFrames.water, '5s')),
      svg('path', { class: 'hole-core', d: HOLE.core })),
  };
}

export class FlowView {
  constructor(container, { onSelect, onExpand, onClear, onToggle, onMarquee, onLayout, view, height = null, layout = 'rings' }) {
    this.userH = height;
    this.mode = LAYOUTS[layout] ? layout : 'rings';
    this.onLayout = onLayout;
    this.container = container;
    this.onSelect = onSelect;
    this.onExpand = onExpand;
    this.onClear = onClear;
    this.onToggle = onToggle;
    this.onMarquee = onMarquee;
    this.view = view ?? {};
    this.topology = null;
    this.nodeEls = new Map();
    this.selected = new Set();
    this.selectMode = false;
    this.pointers = new Map();
    this.gesture = null;

    const button = (label, title, onclick, cls = '') => h('button', { type: 'button', class: `map-btn${cls}`, title, 'aria-label': title, onclick }, label);
    this.zoomLabel = button('100%', 'Actual size', () => this.#zoomBy(1 / this.view.k), ' map-zoom');
    this.layoutBtns = Object.entries(LAYOUTS).map(([mode, { title }]) => {
      const b = button(layoutIcon(mode), title, () => {
        this.setLayout(mode);
        this.onLayout?.(mode);
      }, ' map-layout');
      b.dataset.mode = mode;
      b.setAttribute('aria-pressed', String(mode === this.mode));
      return b;
    });
    this.controls = h('div', { class: 'map-controls' },
      h('span', { class: 'map-layouts', role: 'group', 'aria-label': 'Layout' }, this.layoutBtns),
      button('−', 'Zoom out', () => this.#zoomBy(1 / ZOOM.step), ' map-step'),
      this.zoomLabel,
      button('+', 'Zoom in', () => this.#zoomBy(ZOOM.step), ' map-step'),
      button(svg('svg', { class: 'map-fit', viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
        svg('path', { d: 'M1.5 5.5v-4h4M10.5 1.5h4v4M14.5 10.5v4h-4M5.5 14.5h-4v-4' })), 'Fit to view', () => this.#fit(true)));
    this.hint = h('div', { class: 'map-hint', 'aria-hidden': 'true' },
      `Hold ${isMac ? '⌘' : 'Ctrl'} and scroll to zoom · drag to move around`);
    this.width = 0;
    this.height = 0;
    this.expanded = false;
    this.resizer = new ResizeObserver(() => {
      if (!container.isConnected) return this.resizer.disconnect();
      // the canvases' size, so drawing never has to ask (and force a layout)
      this.mapSize = [container.clientWidth, container.clientHeight];
      // Normally the map sets its own height; only popped out does it follow the box.
      const H = this.expanded ? container.clientHeight : 0;
      if (container.clientWidth === this.width && H === this.height) return;
      this.width = container.clientWidth;
      this.height = H;
      // While the monitor list's edge is dragged (body.resizing), the map
      // re-fits only once the drag pauses: re-fitting and culling thousands
      // of nodes at every step made the drag stutter. Meanwhile it just shows
      // more or less of itself. Any other resize (the details panel opening)
      // re-fits at once: deferring it showed the old view, half-culled.
      clearTimeout(this.resizeTimer);
      const settle = () => {
        if (!this.svgEl) return;
        if (this.view.auto) this.#fit(false);
        else {
          if (this.expanded) this.view.h = this.height;
          this.#apply(false);
        }
        this.#redrawNow();
      };
      if (document.body.classList.contains('resizing')) {
        this.resizeTimer = setTimeout(settle, RESIZE_SETTLE);
        this.#redrawNow();
      } else settle();
    });
    this.resizer.observe(container);
    // Everything that moves is drawn on this canvas (#drawWater), over the
    // diagram, which then only repaints when the view or a status changes.
    this.canvas = h('canvas', { class: 'flow-water', 'aria-hidden': 'true' });
    this.marks = h('canvas', { class: 'flow-marks', 'aria-hidden': 'true' });
    // The GPU can drop the water's context (sleep, a driver reset); set it up
    // again when it comes back.
    this.canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
    this.canvas.addEventListener('webglcontextrestored', () => {
      this.gl = undefined;
      this.dirty = true;
    });
    this.inView = true;
    this.seen = new IntersectionObserver(([e]) => { this.inView = e.isIntersecting; });
    this.seen.observe(container);
    // Pointer events are on the map itself, which stays put (the diagram moves
    // inside it); not on its buttons.
    const onMap = (fn) => (e) => {
      if (!e.target.closest('.map-controls, .map-hint')) fn(e);
    };
    container.addEventListener('pointerdown', onMap((e) => this.#down(e)));
    container.addEventListener('pointermove', (e) => this.#move(e));
    container.addEventListener('pointerup', (e) => this.#up(e));
    container.addEventListener('pointercancel', (e) => this.#up(e));
    container.addEventListener('wheel', (e) => this.#wheel(e), { passive: false });
    // iOS Safari's own pinch (gesture events) would zoom the page instead
    for (const t of ['gesturestart', 'gesturechange']) container.addEventListener(t, (e) => e.preventDefault());
    container.addEventListener('click', onMap((e) => {
      if (this.#swallowClick() || !this.svgEl) return;
      if (e.target.closest('.source-hit') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !this.selectMode) this.onSelect(SOURCE);
      else if (!e.target.closest('.node')) this.onClear();
    }));
    // Tabbing to a node that is off screen brings it into view.
    container.addEventListener('focusin', (e) => {
      const node = e.target.closest?.('.node');
      if (node?.matches(':focus-visible')) this.#reveal([...this.nodeEls].find(([, n]) => n.g === node)?.[0]);
    });
  }

  // A height chosen by dragging (null: back to sizing itself to the diagram).
  // A fitted view re-fits to the new size; otherwise the middle stays put.
  setHeight(px) {
    const v = this.view;
    const h0 = v.h;
    this.userH = px == null ? null : Math.round(clamp(px, MAP_H.min, MAP_H.max));
    if (!this.svgEl || v.k == null || this.expanded) return this.userH;
    if (v.auto) this.#fit(false);
    else {
      v.h = this.#height(v.k);
      v.y += (v.h - h0) / 2;
      this.#apply(false);
    }
    return this.userH;
  }

  // Popped out, the map fills its box (sized by CSS) instead of sizing it.
  // The middle of what was on screen stays in the middle.
  setExpanded(on) {
    if (this.expanded === on) return;
    const v = this.view;
    const w0 = this.container.clientWidth;
    const h0 = v.h;
    this.expanded = on;
    this.container.style.height = '';
    if (!this.svgEl || v.k == null) return;
    if (v.auto) return this.#fit(false);
    const h = this.#height(v.k);
    Object.assign(v, { x: v.x + (this.container.clientWidth - w0) / 2, y: v.y + (h - h0) / 2, h });
    this.#apply(false);
  }

  // Fit the whole diagram again (the phone menu's middle button).
  fit() {
    if (this.svgEl) this.#fit(true);
  }

  // 'tree' or 'rings'. The nodes glide to their new places.
  setLayout(mode) {
    if (!LAYOUTS[mode] || mode === this.mode) return;
    this.mode = mode;
    for (const b of this.layoutBtns) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    if (this.last) this.render(...this.last);
  }

  // With `focusId`, only that monitor's upstream and downstream are drawn.
  // With SOURCE, everything is, smaller the further it is from the source.
  // Monitors may carry `tagList` ([{name, color}]) and `context` (shown only
  // because something below them matches the filter; drawn faded).
  render(monitors, focusId = null, { selected = new Set(), selectMode = false } = {}) {
    this.last = [monitors, focusId, { selected, selectMode }];
    this.selected = selected;
    this.selectMode = selectMode;
    if (!monitors.length) {
      fill(this.container);
      this.container.style.height = '';
      this.topology = null;
      this.svgEl = null;
      this.nodeEls = new Map();
      return;
    }
    const focus = focusId === SOURCE || monitors.some((m) => m.id === focusId) ? focusId : null;
    let shown = monitors;
    let rel = null;
    if (focus === SOURCE) rel = fromSource(monitors);
    else if (focus != null) {
      rel = lineage(monitors, focus);
      const keep = new Set([focus, ...rel.up.keys(), ...rel.down.keys()]);
      shown = monitors.filter((m) => keep.has(m.id)).map((m) => ({ ...m, parents: m.parents.filter((p) => keep.has(p)), allParents: m.parents }));
    }
    const key = JSON.stringify([this.mode, focus, shown.map((m) => [m.id, m.name, isRound(m) + isBlob(m), m.parents, iconKey(m.icon), m.tagList?.map((t) => t.name + t.color), m.supplierKind, m.supplierName])]);
    if (key !== this.topology) this.#build(shown, key, focus, rel);
    this.#paint(monitors);
  }

  #build(monitors, key, focus, rel) {
    // Where each node is on screen now, so moved nodes can glide over.
    // (Culled nodes have no position on screen; they fade in instead.)
    const before = new Map([...this.nodeEls].filter(([, n]) => !n.off).map(([id, n]) => [id, n.pool.getBoundingClientRect()]));

    this.topology = key;
    const nodeH = monitors.some((m) => m.tagList?.length) ? TAGGED_H : NODE_H;
    // Tracing a monitor (or the source), everything downstream of it gets a
    // little smaller with each step away.
    const scaleOf = (id) => (rel?.down.has(id) ? Math.max(SHRINK.min, SHRINK.step ** rel.down.get(id)) : 1);
    const L = (this.mode === 'rings' ? ringLayout : treeLayout)(monitors, nodeH, scaleOf);
    const { pos, width, height } = L;
    const oldBoxes = this.boxes;
    this.boxes = new Map([...pos].map(([id, p]) => [id, { x: p.x, y: p.y, w: p.w, h: p.h, round: p.round }]));
    const { x: srcX, y: srcY } = L.source;

    const edges = svg('g', { class: 'edges' });
    const nodes = svg('g', { class: 'nodes' });
    const labels = svg('g', { class: 'group-labels' });
    this.edgeEls = [];
    this.nodeEls = new Map();

    // A stream's bed, and its water when it's dry or still; flowing water
    // and foam are drawn on the canvas from `path`.
    const addEdge = (parentId, childId, d) => {
      const g = svg('g', { class: 'stream' },
        svg('path', { class: 'bed', d }),
        svg('path', { class: 'water', d }));
      edges.append(g);
      this.edgeEls.push({ parentId, childId, g, d, path: new Path2D(d) });
    };

    for (const m of monitors) {
      const c = pos.get(m.id);
      if (!m.parents.length) addEdge(null, m.id, L.stream(null, c, m.id));
      for (const parentId of m.parents) {
        const p = pos.get(parentId);
        if (!p) continue;
        addEdge(parentId, m.id, L.stream(p, c, m.id + parentId));
      }
    }

    for (const m of monitors) {
      const { x, y, s: scale } = pos.get(m.id);
      const group = isRound(m);
      const blob = isBlob(m);
      const W = group ? roundD(m) : NODE_W;
      const H = group ? roundD(m) : nodeH;
      // where ripples start: the badge, or a group's whole circle
      const badge = group ? { cx: W / 2, cy: W / 2, r: W / 2 } : BADGE;
      // corners: on a circle, where 45° meets the rim
      const corner = group ? W / 2 - (W / 2) * Math.SQRT1_2 : 0;
      const title = svg('title');
      const sub = svg('text', { class: 'sub', x: TEXT_X, y: 42 });
      const nameFit = fitText(m.name, NAME_ROOM, NAME_FONT);
      const name = svg('text', { class: 'name', x: TEXT_X, y: 24 }, nameFit);
      const pool = svg('rect', { class: `pool${group && m.icon?.kind === 'image' ? ' pool-image' : ''}`, width: W, height: H, rx: group ? W / 2 : 14 });
      const parentCount = (m.allParents ?? m.parents).length;
      const role = m.id === focus ? ' focused' : rel?.up.has(m.id) ? ' upstream' : rel?.down.has(m.id) ? ' downstream' : '';
      const expand = svg('g', {
        class: 'expand',
        transform: group ? `translate(${W - corner},${corner})` : `translate(${NODE_W - 3},3)`,
        tabindex: 0,
        role: 'button',
        'aria-label': `Show details for ${m.name}`,
        onclick: (e) => {
          e.stopPropagation();
          if (!this.#swallowClick()) this.onExpand(m.id);
        },
        onkeydown: (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          this.onExpand(m.id);
        },
      },
      svg('title', {}, 'Show details'),
      svg('circle', { r: 11 }),
      // an "i": details
      svg('path', { d: 'M0 -0.6V4.8' }),
      svg('path', { class: 'i-dot', d: 'M0 -4.4h0.01' }));

      const supply = !group && m.supplierKind ? supplyBadge(m.supplierKind, m.supplierName ?? 'its source') : null;
      const inner = svg('g', { class: 'node-inner' },
        title,
        svg('rect', { class: 'sel-ring', x: -4, y: -4, width: W + 8, height: H + 8, rx: group ? W / 2 + 4 : 18 }),
        pool,
        blob ? sourceBlob(W / 2, m.sourceServer) : group
          ? svg('g', { class: `node-badge group-badge${m.icon ? ` kind-${m.icon.kind}` : ''}` },
            iconSvg(m.icon, W / 2, W / 2, m.icon?.kind === 'image' ? GROUP.image : GROUP.glyph, 'group-clip') ?? svg('circle', { class: 'dot', cx: W / 2, cy: W / 2, r: 7 }))
          : svg('g', { class: `node-badge${m.icon ? ` kind-${m.icon.kind}` : ''}` },
            svg('circle', { class: 'ring', cx: BADGE.cx, cy: BADGE.cy, r: BADGE.r }),
            iconSvg(m.icon, BADGE.cx, BADGE.cy, 18, 'badge-clip') ?? svg('circle', { class: 'dot', cx: BADGE.cx, cy: BADGE.cy, r: 5 })),
        supply?.el,
        group ? null : svg('g', { class: 'clip-name' }, name),
        group ? null : svg('g', { class: 'clip-sub' }, sub),
        !group && parentCount > 1 ? svg('text', { class: 'multi', x: NODE_W - 12, y: 42, 'text-anchor': 'end' }, `⑂${parentCount}`) : null,
        !group && m.tagList?.length ? tagRow(m.tagList) : null,
        svg('g', { class: 'sel-mark', transform: group ? `translate(${corner},${corner})` : 'translate(2,2)', 'aria-hidden': 'true' },
          svg('circle', { r: 8 }),
          svg('path', { d: 'M-3.5 0.2L-1 2.7L3.6 -2.2' })),
        expand);
      const toggle = (e) => e.shiftKey || e.metaKey || e.ctrlKey || this.selectMode;
      const g = svg('g', {
        class: 'node',
        transform: `translate(${x},${y})${scale !== 1 ? ` scale(${scale})` : ''}`,
        tabindex: 0,
        role: 'button',
        'aria-pressed': String(m.id === focus),
        'aria-label': m.id === focus ? `${m.name}, focused. Activate to show everything.` : `Focus on ${m.name}`,
        onclick: (e) => {
          if (this.#swallowClick()) return;
          if (toggle(e)) this.onToggle(m.id);
          else this.onSelect(m.id);
        },
        onkeydown: (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          if (toggle(e)) this.onToggle(m.id);
          else this.onSelect(m.id);
        },
      }, inner);
      nodes.append(g);
      let groupLabel = null;
      if (group) {
        // The name label is drawn over every node (so a neighbour can't hide
        // it), shown while the pointer or keyboard focus is on the group.
        const w = textWidth(m.name, `600 ${GROUP.label}px ${FONT_STACK}`) + 18;
        const { w: bw, h: bh } = pos.get(m.id);
        const label = svg('g', {
          class: `group-label${m.id === focus ? ' pinned' : ''}`,
          transform: `translate(${x + bw / 2},${y + bh + 6 * scale})${scale !== 1 ? ` scale(${scale})` : ''}`,
          'aria-hidden': 'true',
        },
        svg('rect', { x: -w / 2, y: 0, width: w, height: 22, rx: 11 }),
        svg('text', { x: 0, y: 11.5, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, m.name));
        labels.append(label);
        groupLabel = { el: label, x: x + bw / 2 - (w * scale) / 2, y: y + bh + 6 * scale, w: w * scale, h: 22 * scale, r: 11 * scale };
        const show = (on) => () => label.classList.toggle('show', on);
        g.addEventListener('pointerenter', show(true));
        g.addEventListener('pointerleave', show(false));
        g.addEventListener('focus', show(true));
        g.addEventListener('blur', show(false));
      }
      // the details button's centre (node coordinates): the marks canvas leaves it uncovered
      const expandAt = group ? { x: W - corner, y: corner } : { x: NODE_W - 3, y: 3 };
      // what the name and subline show, and whether they scroll (hovered)
      const text = { hover: false, name, nameFull: m.name, nameFit, multi: parentCount > 1, subFull: '', subFit: '' };
      const scroll = (on) => () => {
        text.hover = on;
        marquee(name, text.nameFull, text.nameFit, 'name-clip', NAME_FONT, on);
        marquee(sub, text.subFull, text.subFit, text.multi ? 'sub-clip-multi' : 'sub-clip', SUB_FONT, on);
      };
      if (supply) {
        // its source's mark warbles while the card is pointed at, focused or traced
        const lit = (yes) => () => supply.warble(yes || m.id === focus);
        g.addEventListener('pointerenter', lit(true));
        g.addEventListener('pointerleave', lit(false));
        g.addEventListener('focus', lit(true));
        g.addEventListener('blur', lit(false));
        if (m.id === focus) requestAnimationFrame(() => supply.warble(true));
      }
      if (!group) {
        g.addEventListener('pointerenter', scroll(true));
        g.addEventListener('pointerleave', scroll(false));
        g.addEventListener('focus', scroll(true));
        g.addEventListener('blur', scroll(false));
      }
      this.nodeEls.set(m.id, { g, inner, pool, title, sub, role, tags: m.tagList ?? [], s: scale, badge, expandAt, label: groupLabel, text, still: blob, supply: Boolean(supply) });
    }

    const hole = sourceHole(srcX, srcY, focus === SOURCE);
    hole.hit.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this.onSelect(SOURCE);
    });
    // The warbling hole changes shape every frame. Inside the diagram that
    // made the browser repaint every card each frame, so it's drawn in two
    // small SVGs of its own, one under the diagram and one over it, moved
    // with the same transform (#apply).
    this.holeLayers = [hole.under, hole.over].map((g, i) => svg('svg', { class: `flow-hole${i ? ' over' : ''}`, 'aria-hidden': 'true' }, svg('g', { class: 'hole-view' }, g)));
    this.sourceBox = { x: srcX - 40, y: srcY - 40, w: 80, h: 80 };
    // Hover and keyboard focus on the hit area light up the hole. (Classes,
    // not CSS :has(): that re-checked the whole map every frame.)
    const mark = (cls, on) => this.holeLayers.forEach((l) => l.classList.toggle(cls, on));
    hole.hit.addEventListener('pointerenter', () => mark('hover', true));
    hole.hit.addEventListener('pointerleave', () => mark('hover', false));
    hole.hit.addEventListener('focus', () => mark('kbd', hole.hit.matches(':focus-visible')));
    hole.hit.addEventListener('blur', () => mark('kbd', false));

    // Streams and cards are two SVGs, so the water's canvas can go between
    // them (under the cards). Both move together (#show).
    this.viewEl = svg('g', { class: 'viewport' }, nodes, labels, hole.hit);
    this.streamsEl = svg('svg', { class: 'flow-svg flow-streams', width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' }, edges);
    this.size = { width, height };
    if (this.gl) this.gl.key = null; // new streams
    // The diagram is drawn at its own size and moved as a whole (#show), so
    // the browser slides the pixels it already has instead of redrawing
    // every card on every frame of a pan. Pointer events are on the map.
    this.holeOrigin = [srcX - 100, srcY - 100];
    for (const l of this.holeLayers) {
      l.setAttribute('width', 200);
      l.setAttribute('height', 200);
      l.setAttribute('viewBox', `${srcX - 100} ${srcY - 100} 200 200`);
    }
    const root = svg('svg', {
      class: `flow-svg layout-${this.mode}${focus != null ? ' focusing' : ''}`,
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': 'Monitor hierarchy flow diagram. Drag to move around; hold Ctrl or ⌘ and scroll, or pinch, to zoom.',
    },
    svg('defs', {},
      glowFilter('glow-box', { x: '-50%', y: '-50%', width: '200%', height: '200%' }),
      // enlarged image icons stay inside their circle (in each node's own
      // coordinates, which are the same for every card and every group)
      svg('clipPath', { id: 'badge-clip' }, svg('circle', { cx: BADGE.cx, cy: BADGE.cy, r: BADGE.r - 1 })),
      svg('clipPath', { id: 'group-clip' }, svg('circle', { cx: GROUP.d / 2, cy: GROUP.d / 2, r: GROUP.d / 2 - 1.25 })),
      // a scrolling name or subline (marquee()), in node coordinates
      svg('clipPath', { id: 'name-clip' }, svg('rect', { x: TEXT_X, y: 8, width: NAME_ROOM, height: 22 })),
      svg('clipPath', { id: 'sub-clip' }, svg('rect', { x: TEXT_X, y: 31, width: subRoom(false), height: 16 })),
      svg('clipPath', { id: 'sub-clip-multi' }, svg('rect', { x: TEXT_X, y: 31, width: subRoom(true), height: 16 }))),
    this.viewEl);
    this.holeOff = undefined;
    this.rasterK = null;
    this.small = undefined;
    fill(this.container, this.holeLayers[0], this.streamsEl, this.canvas, root, this.marks, this.holeLayers[1], this.controls, this.hint);
    this.dirty = true;
    this.#startWater();
    // Each stream's extent, so the ones off screen can stop animating.
    for (const e of this.edgeEls) {
      const b = e.g.getBBox();
      e.box = { x: b.x, y: b.y, w: b.width, h: b.height };
      e.off = false;
    }
    this.svgEl = root;
    this.gesture = null;
    this.pointers.clear();

    const oldSource = this.sourceAt;
    this.sourceAt = { x: srcX, y: srcY };
    const anchor = focus === SOURCE ? this.sourceAt
      : focus != null ? { x: pos.get(focus).x + pos.get(focus).w / 2, y: pos.get(focus).y + pos.get(focus).h / 2 }
      : L.centre ?? null;
    this.content = { width, height, anchor };
    const fitKey = JSON.stringify([this.mode, focus, monitors.map((m) => m.id)]);
    const v = this.view;
    const keyChanged = v.key !== fitKey || v.k == null;
    // Leaving a trace: the monitor that was traced stays exactly where it is
    // on screen, at the same zoom, and the rest fills in around it.
    const was = keyChanged && focus == null ? (v.focus === SOURCE ? oldSource : oldBoxes?.get(v.focus)) : null;
    const now = was && (v.focus === SOURCE ? this.sourceAt : this.boxes.get(v.focus));
    v.key = fitKey;
    v.focus = focus;
    if (keyChanged) v.auto = true;
    this.width = this.container.clientWidth;
    if (now) {
      Object.assign(v, { x: v.x + (was.x - now.x) * v.k, y: v.y + (was.y - now.y) * v.k, h: this.#height(v.k), auto: false });
      this.#apply(false);
    } else if (v.auto) this.#fit(false);
    else this.#apply(false);
    if (before.size && !reducedMotion()) this.#animate(before, edges);
  }

  // ---- map navigation -------------------------------------------------------

  #maxHeight() {
    if (this.expanded) return this.container.clientHeight;
    if (this.userH) return this.userH;
    return Math.max(VIEW_MIN_H, Math.round(window.innerHeight * (this.container.clientWidth < 600 ? 0.6 : 0.72)));
  }

  // The map's height: the diagram at zoom `k`, within limits.
  #height(k) {
    if (this.expanded) return this.container.clientHeight;
    if (this.userH) return this.userH;
    return clamp(Math.ceil(this.content.height * k), VIEW_MIN_H, this.#maxHeight());
  }

  // Fit the whole diagram (or, when focused and too big, the part around the
  // focused monitor), never larger than actual size.
  #fit(animate) {
    const W = this.container.clientWidth;
    if (!W || !this.content) return;
    const { width: cw, height: ch, anchor } = this.content;
    const k = clamp(Math.min(1, W / cw, this.#maxHeight() / ch), FIT_MIN, 1);
    const H = this.#height(k);
    const place = (size, total, at) => (total * k <= size ? (size - total * k) / 2 : at == null ? 0 : clamp(size / 2 - at * k, size - total * k, 0));
    Object.assign(this.view, {
      k,
      x: cw * k <= W ? (W - cw * k) / 2 : place(W, cw, anchor?.x ?? cw / 2),
      y: place(H, ch, anchor?.y),
      h: H,
      auto: true,
    });
    this.#apply(animate);
  }

  #apply(animate) {
    const v = this.view;
    if (!this.viewEl) return;
    this.svgEl.classList.toggle('lod-far', v.k < LOD.details);
    this.#scheduleCull();
    if (!this.expanded) this.container.style.height = `${v.h}px`;
    // A glide (Fit, bringing a monitor into view) runs in the canvas's frame
    // loop (#tick), so the diagram, the hole and the water move together; a
    // CSS transition ran a frame or two apart from the canvas.
    const to = { k: v.k, x: v.x, y: v.y };
    if (animate && !reducedMotion() && this.inView && this.shown) {
      this.glide = { from: this.shown, to, t0: performance.now() };
      this.#show(this.shown); // (a rebuilt diagram starts where the old one was)
    } else {
      this.glide = null;
      this.#show(to);
    }
    const zoom = `${Math.round(v.k * 100)}%`;
    if (this.zoomLabel.textContent !== zoom) this.zoomLabel.textContent = zoom; // (a rewrite every move costs a layout)
    if (reducedMotion()) this.#drawWater(0); // otherwise the next frame does
  }

  // Where the diagram is drawn right now (the view, or part-way to it). The
  // layers are composited (will-change), so a pan only moves pixels.
  #show(p) {
    this.shown = p;
    // Touch devices zoomed far out: the SVGs are made that small (their
    // viewBox scales the diagram into them) rather than scaled down, so their
    // layers stay about the screen's size. A pan still only moves them; each
    // step of a zoom redraws them.
    const small = COARSE && p.k < LOD.layer;
    const { width = 0, height = 0 } = this.size ?? {};
    for (const el of [this.streamsEl, this.svgEl]) {
      if (!el) continue;
      el.setAttribute('width', small ? width * p.k : width);
      el.setAttribute('height', small ? height * p.k : height);
      el.style.transform = `translate(${p.x}px, ${p.y}px)${small ? '' : ` scale(${p.k})`}`;
    }
    // the source's layers are only the source's size, placed where it is
    const [ox, oy] = this.holeOrigin ?? [0, 0];
    for (const el of this.holeLayers ?? []) el.style.transform = `translate(${p.x + p.k * ox}px, ${p.y + p.k * oy}px) scale(${p.k})`;
    if (small !== this.small) {
      this.small = small;
      if (!small) this.rasterK = p.k; // a fresh layer, drawn at this zoom
    }
    if (!small) this.#sharpenLater();
  }

  // A composited layer keeps the scale it was first drawn at. Zooming in, that
  // enlarges its pixels: once the zoom settles past it, the layers are drawn
  // again at the current one. Zooming out, it costs memory: the layer comes
  // into view at the old, finer scale, and far enough out that's hundreds of
  // megabytes (an iPhone kills the page), so it's redrawn straight away, even
  // mid-pinch. Dropping will-change for a frame redraws it. (Headless Chrome
  // redraws by itself; a real window doesn't.)
  #sharpenLater() {
    const k = this.shown?.k;
    if (!k) return;
    this.rasterK ??= k; // new layers start at the current zoom
    clearTimeout(this.sharpTimer);
    if (k < this.rasterK * 0.6) return this.#sharpen();
    if (k <= this.rasterK * 1.1) return;
    this.sharpTimer = setTimeout(() => {
      if (this.glide || this.gesture) return this.#sharpenLater();
      this.#sharpen();
    }, 250);
  }

  #sharpen() {
    this.rasterK = this.shown.k;
    const els = this.#layers();
    for (const el of els) el.style.willChange = 'auto';
    // two frames: the first is drawn without it, the second puts it back
    cancelAnimationFrame(this.sharpFrame);
    this.sharpFrame = requestAnimationFrame(() => {
      this.sharpFrame = requestAnimationFrame(() => els.forEach((el) => (el.style.willChange = '')));
    });
  }

  #layers() {
    return [this.streamsEl, this.svgEl, ...(this.holeLayers ?? [])].filter(Boolean);
  }


  #glideStep(now) {
    const { from, to, t0 } = this.glide;
    const u = Math.min(1, (now - t0) / 300);
    const e = 1 - (1 - u) ** 3; // ease-out
    this.#show({ k: from.k + (to.k - from.k) * e, x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e });
    if (u === 1) this.glide = null;
  }

  // Only what is on screen (plus a margin) is drawn and animates; checked a
  // few times a second while the view moves. Off screen, streams aren't drawn
  // at all and cards only as an outline (so they can still be tabbed to):
  // anything moving in the diagram makes the browser repaint everything that
  // is drawn, so that is kept to what you can see.
  #scheduleCull() {
    if (this.cullTimer) return;
    this.cullTimer = setTimeout(() => {
      this.cullTimer = null;
      this.#cull();
    }, 100);
  }

  #cull() {
    const v = this.view;
    if (!this.svgEl?.isConnected || !this.edgeEls) return;
    const m = 240 / v.k; // room for a fast pan between two checks
    const x0 = -v.x / v.k - m;
    const y0 = -v.y / v.k - m;
    const x1 = x0 + this.container.clientWidth / v.k + 2 * m;
    const y1 = y0 + v.h / v.k + 2 * m;
    const out = (b) => b.x > x1 || b.y > y1 || b.x + b.w < x0 || b.y + b.h < y0;
    let changed = false;
    for (const e of this.edgeEls) {
      const off = !e.box || out(e.box);
      if (off === e.off) continue;
      e.g.classList.toggle('offscreen', (e.off = off));
      changed = true;
    }
    const holeOff = !this.sourceBox || out(this.sourceBox);
    if (holeOff !== this.holeOff) {
      this.holeOff = holeOff;
      for (const l of this.holeLayers ?? []) holeOff ? l.pauseAnimations() : l.unpauseAnimations();
    }
    for (const [id, n] of this.nodeEls) {
      const off = out(this.boxes.get(id));
      if (off === n.off) continue;
      n.g.classList.toggle('offscreen', (n.off = off));
      changed = true;
    }
    if (changed) this.#waterChanged();
  }

  // Zoom by `factor` keeping the point (sx, sy) of the diagram where it is.
  #zoomAt(factor, sx, sy, animate) {
    const v = this.view;
    const k = clamp(v.k * factor, ZOOM.min, ZOOM.max);
    if (Math.abs(k - v.k) < 1e-4) return;
    v.x = sx - (sx - v.x) * (k / v.k);
    v.y = sy - (sy - v.y) * (k / v.k);
    v.k = k;
    v.auto = false;
    this.#apply(animate);
  }

  #zoomBy(factor) {
    this.#zoomAt(factor, this.container.clientWidth / 2, this.view.h / 2, true);
  }

  #panTo(x, y, animate) {
    Object.assign(this.view, { x, y, auto: false });
    this.#apply(animate);
  }

  #reveal(id) {
    const b = this.boxes.get(id);
    if (!b) return;
    const v = this.view;
    const W = this.container.clientWidth;
    const left = v.x + b.x * v.k;
    const top = v.y + b.y * v.k;
    if (left >= 0 && top >= 0 && left + b.w * v.k <= W && top + b.h * v.k <= v.h) return;
    this.#panTo(W / 2 - (b.x + b.w / 2) * v.k, v.h / 2 - (b.y + b.h / 2) * v.k, true);
  }

  // Pinch-zoom on a trackpad arrives as a wheel event with ctrlKey set.
  // A plain wheel scrolls the page as usual, with a hint.
  #wheel(e) {
    if (!(e.ctrlKey || e.metaKey)) {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) this.#showHint();
      return;
    }
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const r = this.#origin();
    this.#zoomAt(Math.exp(-dy * (Math.abs(dy) < 40 ? 0.012 : 0.002)), e.clientX - r.left, e.clientY - r.top, false);
  }

  #showHint() {
    this.hint.classList.add('show');
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => this.hint.classList.remove('show'), 1400);
  }

  // A click that ends a drag or a pinch is not a click.
  #swallowClick() {
    const s = this.suppressClick;
    this.suppressClick = false;
    return s;
  }

  // The map's top-left corner inside its border, in client coordinates.
  #origin() {
    const r = this.container.getBoundingClientRect();
    return { left: r.left + this.container.clientLeft, top: r.top + this.container.clientTop };
  }

  // Diagram coordinates of a pointer.
  #point(e) {
    const r = this.#origin();
    const v = this.view;
    return { x: (e.clientX - r.left - v.x) / v.k, y: (e.clientY - r.top - v.y) / v.k };
  }

  // One pointer: drag pans, and with shift/ctrl/⌘ (or in select mode) draws
  // a selection box instead; Alt/⌥ makes the box take away from the
  // selection. Two pointers: pinch to zoom and pan.
  #down(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2) {
      this.#endMarquee();
      this.container.classList.remove('panning');
      const [a, b] = [...this.pointers.values()];
      const r = this.#origin();
      this.gesture = {
        type: 'pinch',
        d: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        mx: (a.x + b.x) / 2 - r.left,
        my: (a.y + b.y) / 2 - r.top,
        view: { ...this.view },
      };
      for (const id of this.pointers.keys()) this.#capture(id);
      return;
    }
    if (this.pointers.size > 2) return;
    this.suppressClick = false;
    const select = e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || this.selectMode;
    this.gesture = {
      type: select ? 'marquee' : 'pan',
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      threshold: e.pointerType === 'touch' ? 8 : 4,
      active: false,
      view: { x: this.view.x, y: this.view.y },
      mode: e.altKey ? 'remove' : 'add',
      start: this.#point(e),
      base: new Set(this.selected),
      result: null,
      rect: null,
    };
    if (!e.target.closest('.node')) e.preventDefault(); // no text selection while dragging
  }

  #move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX;
    p.y = e.clientY;
    const g = this.gesture;
    if (!g) return;
    if (g.type === 'pinch') {
      const [a, b] = [...this.pointers.values()];
      const r = this.#origin();
      const mx = (a.x + b.x) / 2 - r.left;
      const my = (a.y + b.y) / 2 - r.top;
      const k = clamp(g.view.k * Math.hypot(a.x - b.x, a.y - b.y) / g.d, ZOOM.min, ZOOM.max);
      // the diagram point that was under the fingers stays under them
      this.view.k = k;
      this.#panTo(mx - (g.mx - g.view.x) * (k / g.view.k), my - (g.my - g.view.y) * (k / g.view.k), false);
      return;
    }
    if (e.pointerId !== g.id) return;
    if (!g.active) {
      if (Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < g.threshold) return;
      g.active = true;
      this.#capture(e.pointerId); // keep the drag going outside the diagram
      if (g.type === 'pan') this.container.classList.add('panning');
      else {
        g.rect = svg('rect', { class: 'marquee', rx: 4 });
        this.viewEl.append(g.rect);
      }
    }
    if (g.type === 'pan') {
      this.#panTo(g.view.x + e.clientX - g.sx, g.view.y + e.clientY - g.sy, false);
      return;
    }
    const q = this.#point(e);
    const box = { x: Math.min(q.x, g.start.x), y: Math.min(q.y, g.start.y), w: Math.abs(q.x - g.start.x), h: Math.abs(q.y - g.start.y) };
    g.rect.setAttribute('x', box.x);
    g.rect.setAttribute('y', box.y);
    g.rect.setAttribute('width', box.w);
    g.rect.setAttribute('height', box.h);
    const hits = [...this.boxes].filter(([, b]) => b.x < box.x + box.w && b.x + b.w > box.x && b.y < box.y + box.h && b.y + b.h > box.y).map(([id]) => id);
    g.result = new Set(g.base);
    for (const id of hits) {
      if (g.mode === 'remove') g.result.delete(id);
      else g.result.add(id);
    }
    for (const [id, n] of this.nodeEls) n.g.classList.toggle('selected', g.result.has(id));
  }

  #up(e) {
    if (!this.pointers.delete(e.pointerId)) return;
    const g = this.gesture;
    if (!g) return;
    if (g.type === 'pinch') {
      // the finger left behind doesn't start a pan
      this.gesture = null;
      this.suppressClick = true;
      return;
    }
    if (e.pointerId !== g.id) return;
    this.gesture = null;
    this.container.classList.remove('panning');
    if (!g.active) return;
    this.suppressClick = e.type === 'pointerup';
    if (g.type === 'marquee') {
      g.rect.remove();
      this.onMarquee([...g.result]);
    }
  }

  #endMarquee() {
    const g = this.gesture;
    if (g?.type !== 'marquee' || !g.active) return;
    g.rect.remove();
    for (const [id, n] of this.nodeEls) n.g.classList.toggle('selected', this.selected.has(id));
  }

  #capture(pointerId) {
    try {
      this.container.setPointerCapture(pointerId);
    } catch {
      // pointer already gone
    }
  }

  // FLIP: start each surviving node where it was and let it glide into place;
  // new nodes and the streams fade in once things have settled.
  #animate(before, edges) {
    const k = this.view.k; // the nodes' own coordinates are scaled by the zoom
    for (const [id, n] of this.nodeEls) {
      const was = before.get(id);
      if (!was) {
        n.inner.animate([{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'none' }],
          { duration: 380, delay: 220, easing: 'ease-out', fill: 'backwards' });
        continue;
      }
      // in the node's own units, which its scale shrinks too
      const now = n.pool.getBoundingClientRect();
      const dx = (was.left - now.left) / (k * n.s);
      const dy = (was.top - now.top) / (k * n.s);
      const r = was.width / now.width;
      if (Math.abs(dx) + Math.abs(dy) < 1 && Math.abs(r - 1) < 0.01) continue;
      n.inner.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${r})` }, { transform: 'none' }],
        { duration: 520, easing: 'cubic-bezier(.2,.75,.25,1)' });
    }
    for (const el of [edges, this.canvas, this.marks]) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, delay: 380, easing: 'ease-out', fill: 'backwards' });
  }

  // Update colours and text in place so the flow animation never restarts.
  #paint(monitors) {
    const byId = new Map(monitors.map((m) => [m.id, m]));
    for (const e of this.edgeEls) {
      const state = e.parentId == null ? 'flow' : streamState(byId.get(e.parentId));
      const child = byId.get(e.childId);
      e.state = state;
      e.g.setAttribute('class', `stream ${state} to-${child?.status}${e.off ? ' offscreen' : ''}`);
    }
    this.container.classList.toggle('selecting', this.selectMode);
    for (const [id, n] of this.nodeEls) {
      const { g, title, sub, role, tags, off } = n;
      const m = byId.get(id);
      if (!m) continue;
      const sel = this.selected.has(id) ? ' selected' : '';
      const sev = m.sev && m.sev !== 'info' ? ` sev-${m.sev}` : '';
      Object.assign(n, { status: m.status, sev: m.status === 'up' && sev ? m.sev : null, context: Boolean(m.context), selected: Boolean(sel) });
      g.setAttribute('class', `node ${m.status} type-${m.type}${isBlob(m) ? ' blob-node' : ''}${role}${sel}${sev}${m.context ? ' context' : ''}${off ? ' offscreen' : ''}`);
      const t = n.text;
      t.subFull = subline(m);
      const round = isRound(m);
      t.subFit = round ? t.subFull : fitText(t.subFull, subRoom(t.multi), SUB_FONT);
      if (round) sub.textContent = t.subFull;
      else marquee(sub, t.subFull, t.subFit, t.multi ? 'sub-clip-multi' : 'sub-clip', SUB_FONT, t.hover);
      const issues = (m.issues ?? []).map((i) => `\n⚠ ${i.name}${i.value ? `: ${i.value}` : ''}`).join('');
      title.textContent = `${m.name} — ${statusText(m)}${m.msg ? `\n${m.msg}` : ''}${issues}${tags.length ? `\nTags: ${tags.map((t) => t.name).join(', ')}` : ''}`;
    }
    this.#waterChanged();
  }

  // ---- the canvases: flowing water, foam, ripples and pulses ----------------
  //
  // Nothing in the SVGs animates (anything that did made the browser repaint
  // all of them every frame). What moves is drawn on two canvases, with the
  // sizes and speeds the old CSS animations had: the water and foam on
  // `canvas`, between the streams' SVG and the cards' (so it runs under the
  // cards, and shows through faded ones), and the ripple on up cards and the
  // pulse on down and warning/severe cards on `marks`, over the cards.
  //
  // The water is drawn with WebGL (WaterGL): every stream is a strip of
  // triangles that knows how far along its stream each point is, and a shader
  // works out from that and the time whether a pixel is in a dash. Drawing
  // thousands of dashed curves on a 2D canvas made the browser cut every one
  // into dashes again on every frame; this is one draw call. Without WebGL2,
  // the 2D canvas does it the slow way.

  #waterChanged() {
    this.dirty = true;
    if (reducedMotion()) this.#drawWater(0);
  }

  #startWater() {
    if (reducedMotion()) return this.#drawWater(0);
    if (this.waterLoop) return;
    const tick = (t) => {
      if (!this.container.isConnected) {
        this.waterLoop = null;
        return this.seen.disconnect();
      }
      this.waterLoop = requestAnimationFrame(tick);
      if (this.glide) this.#glideStep(t);
      if (this.inView) this.#drawWater(t);
    };
    this.waterLoop = requestAnimationFrame(tick);
  }

  // What to draw: the flowing streams (all of them for WebGL, which costs
  // nothing off screen; the ones in view for the 2D canvas) and, for the cards
  // in view, ripples and pulses.
  #collectWater() {
    this.dirty = false;
    this.ink ??= Object.fromEntries(['water', 'foam', 'up', 'down', 'sev-warning', 'sev-severe']
      .map((k) => [k, getComputedStyle(document.documentElement).getPropertyValue(`--${k}`).trim()]));
    const flowing = (this.edgeEls ?? []).filter((e) => e.state === 'flow');
    if (this.gl) this.gl.streams(flowing, this.edgeEls);
    else {
      this.water2d = new Path2D();
      for (const e of flowing) if (!e.off) this.water2d.addPath(e.path);
    }
    const ripples = new Map(); // scale → [x, y] badge centres
    const pulses = [];
    const holes = []; // nodes with marks over their corner (pulses, a group's ripple)
    const badges = []; // source badges ripples spread over
    for (const [id, n] of this.nodeEls) {
      const b = this.boxes.get(id);
      if (n.off || !b || !n.status) continue;
      const s = n.s;
      if (n.status === 'up' && !n.context && !n.still) { // Zabbix's blob warbles instead
        if (!ripples.has(s)) ripples.set(s, []);
        ripples.get(s).push([b.x + n.badge.cx * s, b.y + n.badge.cy * s, n.badge.r]);
        if (n.supply) badges.push({ b, s });
      }
      // Zabbix's blob turns grey instead of pulsing
      const pulse = n.still ? null : n.status === 'down' ? PULSE.down : n.sev ? PULSE[n.sev] : null;
      if (pulse) pulses.push({ ...pulse, b, s });
      if (pulse || (n.label && n.status === 'up' && !n.context && !n.still)) holes.push({ n, b, s });
    }
    const labels = [...this.nodeEls.values()].filter((n) => n.label && !n.off).map((n) => n.label);
    this.drawn = { ripples, pulses, holes, labels, badges };
  }

  // The canvases are stretched to the map by CSS until they're redrawn at its
  // new size; on a resize, redraw before the frame is painted (the next
  // animation frame is too late: one frame of stretched ripples and outlines).
  #redrawNow() {
    if (this.inView && this.canvas?.isConnected) this.#drawWater(reducedMotion() ? 0 : performance.now());
  }

  // Sizes a canvas to the map; true when it changed.
  #fit2(c, dpr) {
    const [cw, ch] = this.mapSize ?? [this.container.clientWidth, this.container.clientHeight];
    const w = Math.round(cw * dpr);
    const h = Math.round(ch * dpr);
    if (c.width === w && c.height === h) return false;
    c.width = w;
    c.height = h;
    return true;
  }

  #drawWater(t) {
    const c = this.canvas;
    if (!c?.isConnected) return;
    const dpr = window.devicePixelRatio || 1;
    if (this.gl === undefined) this.gl = WaterGL.create(c); // null: no WebGL2
    this.#fit2(c, dpr);
    if (this.dirty) this.#collectWater();
    const { k, x, y } = this.shown ?? this.view;
    const still = reducedMotion();
    const near = k >= LOD.details;
    const ink = this.ink;
    const water = { width: 3, period: 24, on: 14, offset: still ? 0 : -24 * ((t / 1100) % 1), color: ink.water, alpha: 1 };
    const foam = { width: 1.2, period: 28, on: 2, offset: still ? 0 : -24 * ((t / 700) % 1), color: ink.foam, alpha: 0.85 };
    if (this.gl) this.gl.draw({ k, x, y, dpr, w: c.width, h: c.height }, near ? [water, foam] : [water]);
    else {
      const ctx = c.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * x, dpr * y);
      ctx.lineCap = 'round';
      for (const d of near ? [water, foam] : [water]) {
        ctx.globalAlpha = d.alpha;
        ctx.lineWidth = d.width;
        ctx.strokeStyle = d.color;
        ctx.setLineDash([d.on, d.period - d.on]);
        ctx.lineDashOffset = d.offset;
        ctx.stroke(this.water2d);
      }
      ctx.globalAlpha = 1;
    }
    this.#drawMarks(t, { k, x, y, dpr, near, still });
  }

  // Ripples (up cards: ease-out, ×1 → ×1.5, 0.7 → 0 over 2.6s) and pulses
  // (down and warning/severe cards: the outline thickens and back).
  #drawMarks(t, { k, x, y, dpr, near, still }) {
    const c = this.marks;
    const { ripples, pulses } = this.drawn;
    const any = !still && ((near && ripples.size) || pulses.length);
    const resized = this.#fit2(c, dpr);
    if (!any && !this.marksDrawn && !resized) return; // nothing there, nothing to clear
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    this.marksDrawn = any;
    if (!any) return;
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * x, dpr * y);
    const ink = this.ink;
    if (near) {
      const p = 1 - (1 - (t / 2600) % 1) ** 2;
      ctx.globalAlpha = 0.7 * (1 - p);
      ctx.strokeStyle = ink.up;
      for (const [s, at] of ripples) {
        ctx.lineWidth = 2 * s;
        ctx.beginPath();
        for (const [cx, cy, r0] of at) {
          const r = r0 * s * (1 + 0.5 * p);
          ctx.moveTo(cx + r, cy);
          ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        }
        ctx.stroke();
      }
    }
    for (const { color, period, width, alpha, b, s } of pulses) {
      const q = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / period);
      ctx.globalAlpha = 1 - (1 - alpha) * q;
      ctx.strokeStyle = ink[color];
      ctx.lineWidth = (1.5 + (width - 1.5) * q) * s;
      ctx.beginPath();
      ctx.roundRect(b.x, b.y, b.w, b.h, b.round ? b.w / 2 : 14 * s);
      ctx.stroke();
    }
    // This canvas is over the cards: keep what sits on top of them clear,
    // the details button while it shows, the group labels that show and
    // the source badges on cards.
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    for (const { n, b, s } of near ? this.drawn.holes : []) {
      if (!HOVERLESS && !n.g.matches(':hover, :focus-within, .focused')) continue;
      const r = 12.5 * s;
      const cx = b.x + n.expandAt.x * s;
      const cy = b.y + n.expandAt.y * s;
      ctx.moveTo(cx + r, cy);
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    }
    for (const l of this.drawn.labels) {
      if (l.el.classList.contains('show') || l.el.classList.contains('pinned')) ctx.roundRect(l.x - 1, l.y - 1, l.w + 2, l.h + 2, l.r + 1);
    }
    // the source's mark on a card's icon: the ripples go behind it
    for (const { b, s } of this.drawn.badges ?? []) {
      const r = (SUPPLY.d / 2 + 1.5) * s;
      const cx = b.x + SUPPLY.cx * s;
      const cy = b.y + SUPPLY.cy * s;
      ctx.moveTo(cx + r, cy);
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    }
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
  }
}

// The old CSS pulses: alarm (down) 1.6s to 3px; sev-pulse to 4px at 45%.
const PULSE = {
  down: { color: 'down', period: 1600, width: 3, alpha: 1 },
  warning: { color: 'sev-warning', period: 1800, width: 4, alpha: 0.45 },
  severe: { color: 'sev-severe', period: 1100, width: 4, alpha: 0.45 },
};

// A stream's path ("M x,y L x,y …" in rings, "M x,y C …" in the tree) as
// points, finely enough that a 3px line along them looks smooth.
function pathPoints(d) {
  const n = d.match(/-?\d*\.?\d+(?:e-?\d+)?/g).map(Number);
  const cmds = d.match(/[MLC]/g);
  const pts = [];
  let j = 0;
  for (const c of cmds) {
    if (c !== 'C') {
      pts.push([n[j], n[j + 1]]);
      j += 2;
      continue;
    }
    const [x0, y0] = pts[pts.length - 1];
    const [x1, y1, x2, y2, x3, y3] = n.slice(j, j + 6);
    j += 6;
    const len = Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
    const steps = Math.max(4, Math.min(48, Math.ceil(len / 8)));
    for (let i = 1; i <= steps; i++) {
      const u = i / steps;
      const v = 1 - u;
      pts.push([v * v * v * x0 + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * x3, v * v * v * y0 + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * y3]);
    }
  }
  return pts;
}

// The water on the GPU. Each stream is a strip of triangles along its points;
// every vertex carries how far along the stream it is (s) and which side of
// the line it's on, and the fragment shader draws a dash (with round ends,
// like a 2D canvas) wherever (s + offset) falls in the "on" part of the
// pattern. Moving the offset over time makes every stream flow at once.
class WaterGL {
  static create(canvas) {
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false, alpha: true });
    if (!gl) return null;
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      return sh;
    };
    try {
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, WATER_VS));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, WATER_FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
      return new WaterGL(gl, prog);
    } catch (err) {
      console.warn('Water falls back to a 2D canvas:', err);
      return null;
    }
  }

  constructor(gl, prog) {
    this.gl = gl;
    this.prog = prog;
    this.vbo = gl.createBuffer();
    this.ibo = gl.createBuffer();
    this.vao = gl.createVertexArray();
    this.count = 0;
    this.key = null;
    this.u = Object.fromEntries(['u_view', 'u_size', 'u_hw', 'u_dpr', 'u_offset', 'u_period', 'u_on', 'u_color']
      .map((name) => [name, gl.getUniformLocation(prog, name)]));
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    // x, y, normal x, normal y, s, side
    const at = (name, size, offset) => {
      const loc = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 24, offset);
    };
    at('a_pos', 2, 0);
    at('a_nrm', 2, 8);
    at('a_s', 1, 16);
    at('a_side', 1, 20);
    gl.bindVertexArray(null);
  }

  // Uploads the flowing streams, when they changed.
  streams(flowing, all) {
    const key = flowing.length === all.length ? `all${all.length}` : flowing.map((e) => all.indexOf(e)).join(',');
    if (key === this.key) return;
    this.key = key;
    let nv = 0;
    let ni = 0;
    for (const e of flowing) {
      e.pts ??= pathPoints(e.d);
      nv += e.pts.length * 2;
      ni += (e.pts.length - 1) * 6;
    }
    const v = new Float32Array(nv * 6);
    const idx = new Uint32Array(ni);
    let vi = 0;
    let ii = 0;
    for (const e of flowing) {
      const p = e.pts;
      const base = vi / 6;
      let s = 0;
      for (let i = 0; i < p.length; i++) {
        if (i) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        // the normal: averaged over the two segments meeting here
        const a = p[Math.max(0, i - 1)];
        const b = p[Math.min(p.length - 1, i + 1)];
        let nx = a[1] - b[1];
        let ny = b[0] - a[0];
        const l = Math.hypot(nx, ny) || 1;
        nx /= l;
        ny /= l;
        for (const side of [-1, 1]) {
          v.set([p[i][0], p[i][1], nx, ny, s, side], vi);
          vi += 6;
        }
        if (i) {
          const q = base + (i - 1) * 2;
          idx.set([q, q + 1, q + 2, q + 1, q + 3, q + 2], ii);
          ii += 6;
        }
      }
    }
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    this.count = ii;
  }

  draw({ k, x, y, dpr, w, h }, passes) {
    const gl = this.gl;
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.count) return;
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform3f(this.u.u_view, k, x, y);
    gl.uniform2f(this.u.u_size, w / dpr, h / dpr);
    gl.uniform1f(this.u.u_dpr, dpr);
    for (const d of passes) {
      const [r, g, b] = rgb(d.color);
      gl.uniform1f(this.u.u_hw, d.width / 2);
      gl.uniform1f(this.u.u_offset, d.offset);
      gl.uniform1f(this.u.u_period, d.period);
      gl.uniform1f(this.u.u_on, d.on);
      gl.uniform4f(this.u.u_color, r, g, b, d.alpha);
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
  }
}

const WATER_VS = `#version 300 es
in vec2 a_pos; in vec2 a_nrm; in float a_s; in float a_side;
uniform vec3 u_view; uniform vec2 u_size; uniform float u_hw; uniform float u_dpr;
out float v_s; out float v_across;
void main() {
  float k = u_view.x;
  // at least half a device pixel wide, plus a pixel to fade the edge into
  float hw = max(u_hw, 0.5 / (k * u_dpr)) + 1.0 / (k * u_dpr);
  vec2 p = a_pos + a_nrm * a_side * hw;
  vec2 css = p * k + u_view.yz;
  gl_Position = vec4(css.x / u_size.x * 2.0 - 1.0, 1.0 - css.y / u_size.y * 2.0, 0.0, 1.0);
  v_s = a_s;
  v_across = a_side * hw;
}`;

const WATER_FS = `#version 300 es
precision highp float;
in float v_s; in float v_across;
uniform vec3 u_view; uniform float u_hw; uniform float u_dpr;
uniform float u_offset; uniform float u_period; uniform float u_on; uniform vec4 u_color;
out vec4 o;
void main() {
  float px = 1.0 / (u_view.x * u_dpr);      // a device pixel, in diagram units
  float hw = max(u_hw, 0.5 * px);           // thinner than a pixel: wider but fainter
  float faint = u_hw / hw;
  float u = mod(v_s + u_offset, u_period);  // where in the dash pattern
  float along = u <= u_on ? 0.0 : min(u - u_on, u_period - u);
  float d = length(vec2(along, v_across)) - hw; // round ends
  float a = clamp(0.5 - d / px, 0.0, 1.0) * faint * u_color.a;
  o = vec4(u_color.rgb * a, a);
}`;

// "#38bdf8" → [r, g, b] in 0..1
function rgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
