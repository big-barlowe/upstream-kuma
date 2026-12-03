// How resource history thins with age (Settings → General → History
// retention): a curve of points { day, pct } from day 0, where pct is the
// resolution kept at that age (100% = one value a minute, 50% = one per 2
// minutes…) and the last point's day is when it's deleted. Between points it
// runs straight on the editor's axes (log(1 + day) across, log(pct) up), so
// what you draw is what you get; what is kept steps through powers of two
// (BUCKETS), so older averages nest into coarser ones. No imports: the
// engine (src) uses it as well as the settings page.

export const DAY = 86400000;
export const MAX_DAYS = 365;
export const MAX_POINTS = 12;
export const BUCKETS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024]; // minutes per value
export const PCT_MIN = 100 / BUCKETS[BUCKETS.length - 1];

export const DEFAULT_CURVE = [
  { day: 0, pct: 100 },
  { day: 2, pct: 100 },
  { day: 7, pct: 25 },
  { day: 30, pct: 6.25 },
  { day: 90, pct: 1.56 },
];

export const roundDay = (d) => (d < 10 ? Math.round(d * 10) / 10 : Math.round(d));
export const roundPct = (p) => Number(p.toPrecision(3));

// A curve as saved: sorted, from day 0, at most MAX_DAYS, never finer with
// age (thinned data can't come back). Throws an Error with a reason.
export function normalizeCurve(input) {
  if (!Array.isArray(input) || input.length < 2) throw new Error('The history curve needs at least two points');
  if (input.length > MAX_POINTS) throw new Error(`The history curve has at most ${MAX_POINTS} points`);
  const pts = input.map((p) => ({ day: Number(p?.day), pct: Number(p?.pct) }));
  if (pts.some((p) => !Number.isFinite(p.day) || !Number.isFinite(p.pct))) throw new Error('Every point of the history curve needs a day and a resolution');
  pts.sort((a, b) => a.day - b.day);
  pts[0].day = 0;
  let prev = null;
  const out = [];
  for (const p of pts) {
    const day = roundDay(Math.min(MAX_DAYS, Math.max(0, p.day)));
    const pct = roundPct(Math.min(prev ? prev.pct : 100, Math.max(PCT_MIN, Math.min(100, p.pct))));
    if (prev && day <= prev.day) throw new Error('Two points of the history curve are on the same day');
    out.push(prev = { day, pct });
  }
  if (out[out.length - 1].day < 1) throw new Error('Keep resource history for a day at least');
  return out;
}

export const endDay = (curve) => curve[curve.length - 1].day;

// The resolution (%) the curve asks for at `day`: 0 past its end.
export function resolutionAt(curve, day) {
  if (day > endDay(curve)) return 0;
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    if (day <= b.day) {
      const f = (Math.log1p(day) - Math.log1p(a.day)) / (Math.log1p(b.day) - Math.log1p(a.day) || 1);
      return Math.exp(Math.log(a.pct) + f * (Math.log(b.pct) - Math.log(a.pct)));
    }
  }
  return curve[curve.length - 1].pct;
}

// Minutes per value for a resolution: the nearest bucket on the log scale.
export function bucketFor(pct) {
  const k = Math.round(Math.log2(100 / Math.max(PCT_MIN, Math.min(100, pct))));
  return BUCKETS[Math.max(0, Math.min(BUCKETS.length - 1, k))];
}

// What is kept, as bands [{ from, to, minutes }] (days) from 0 to the end:
// the curve rounded to BUCKETS. Its area (days / minutes) is the storage.
export function bands(curve) {
  const cuts = [];
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    cuts.push(a.day);
    const la = Math.log2(100 / a.pct);
    const lb = Math.log2(100 / b.pct);
    // where log2(100 / pct), straight along the segment (in log1p days), crosses k + ½
    for (let k = Math.ceil(Math.min(la, lb) - 0.5); k + 0.5 < Math.max(la, lb); k++) {
      const t = (k + 0.5 - la) / (lb - la);
      if (t > 0 && t < 1) cuts.push(Math.expm1(Math.log1p(a.day) + t * (Math.log1p(b.day) - Math.log1p(a.day))));
    }
  }
  cuts.push(endDay(curve));
  const out = [];
  for (let i = 1; i < cuts.length; i++) {
    const from = cuts[i - 1];
    const to = cuts[i];
    if (to <= from) continue;
    const minutes = bucketFor(resolutionAt(curve, (from + to) / 2));
    const last = out[out.length - 1];
    if (last && last.minutes === minutes) last.to = to;
    else out.push({ from, to, minutes });
  }
  return out;
}

// What `prev` keeps that `next` doesn't, as rectangles on the chart's axes:
// [{ from, to (days), top (the % prev keeps), bottom (the % next keeps, or
// null: deleted) }].
export function losses(prev, next) {
  const bandAt = (curve, d) => bands(curve).find((b) => d >= b.from && d <= b.to)?.minutes ?? null;
  const cuts = [...new Set([0, ...[...bands(prev), ...bands(next)].flatMap((b) => [b.from, b.to])])].sort((a, b) => a - b);
  const out = [];
  for (let i = 1; i < cuts.length; i++) {
    const [a, b] = [cuts[i - 1], cuts[i]];
    if (b > endDay(prev)) break;
    const mid = (a + b) / 2;
    const was = bandAt(prev, mid);
    const now = mid > endDay(next) ? null : bandAt(next, mid);
    if (was == null || (now != null && now <= was)) continue;
    const r = { from: a, to: b, top: 100 / was, bottom: now == null ? null : 100 / now };
    const last = out[out.length - 1];
    if (last && last.to === a && last.top === r.top && last.bottom === r.bottom) last.to = b;
    else out.push(r);
  }
  return out;
}

// Values kept per monitor once the history is full, for a monitor read every
// `intervalMin` minutes (it can't keep more than one per check).
export function valuesKept(curve, intervalMin = 1) {
  return bands(curve).reduce((n, b) => n + ((b.to - b.from) * 1440) / Math.max(b.minutes, intervalMin, 1), 0);
}

// "1 min", "4 min", "1 h", "17 h"
export function fmtBucket(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const hrs = minutes / 60;
  return `${hrs < 10 && hrs % 1 ? hrs.toFixed(1) : Math.round(hrs)} h`;
}

// "100%", "6.25%", "0.1%"
export const fmtPct = (p) => `${p >= 10 ? Math.round(p) : p >= 1 ? Number(p.toPrecision(3)) : Number(p.toPrecision(2))}%`;
