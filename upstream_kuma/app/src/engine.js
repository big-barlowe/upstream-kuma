import { Graph } from './graph.js';
import { DOWN, UP, PENDING, BLOCKED, PAUSED, STATUS_NAMES } from './status.js';
import { log } from './config.js';
import { matchRules, SEVERITIES } from '../public/js/rules.js';
import { evaluate, watches, watcher, probeOids, readable } from './problems.js';
import { zabbixHub } from './zabbix.js';
import { haLookup } from './checkers/homeassistant.js';
import { resourceValues, RESOURCE_EVERY } from './resources.js';
import { DAY, bands, endDay, normalizeCurve, DEFAULT_CURVE } from '../public/js/retention.js';

const BEAT_BUFFER = 60;
// When a child fails we re-probe its parents, unless they were checked
// very recently (keeps a burst of child failures from hammering the parent).
const PROBE_FRESHNESS_MS = 5000;
const SUPPLIER_FRESHNESS_MS = 1000;
const HOUR = 3600000;
const PRUNE_BATCH = 5000;
const UNREACHABLE_TYPES = new Set(['ping', 'tcp', 'dns']);

// 'zabbix' or 'homeassistant' when `m` watches a source itself rather than
// something in it.
export function sourceServer(m) {
  if (m.type === 'zabbix' && !m.config?.hostId && !m.config?.host) return 'zabbix';
  if (m.type === 'ha_entity' && !m.config?.entityId) return 'homeassistant';
  return null;
}

// Which source monitor supplies each monitor (a Zabbix host its Zabbix
// server's, a Home Assistant entity its instance's): the first active one
// for the same server. → Map(monitor id → source monitor id). It isn't an
// edge: when the source is down, what it supplies can't be read ("Source
// down") but doesn't block what's under it.
export function supplierMap(monitors) {
  const serverOf = (m) => {
    if (m.type === 'zabbix') return `zabbix:${zabbixHub()?.find(m.config?.server)?.id ?? m.config?.server ?? ''}`;
    if (m.type === 'ha_entity') return `homeassistant:${haLookup(m.config?.server)?.id ?? m.config?.server ?? ''}`;
    return null;
  };
  const sources = new Map();
  for (const m of [...monitors].sort((a, b) => Number(b.active) - Number(a.active) || a.id - b.id)) {
    if (sourceServer(m) && !sources.has(serverOf(m))) sources.set(serverOf(m), m.id);
  }
  const out = new Map();
  for (const m of monitors) {
    if (sourceServer(m) || (m.type !== 'zabbix' && m.type !== 'ha_entity')) continue;
    const src = sources.get(serverOf(m));
    if (src != null) out.set(m.id, src);
  }
  return out;
}

export function describeTarget(m) {
  const c = m.config || {};
  switch (m.type) {
    case 'http': return c.url || '';
    case 'tcp': return c.host ? `${c.host}:${c.port}` : '';
    case 'ping': return c.host || '';
    case 'dns': return c.hostname ? `${c.hostname} (${c.recordType || 'A'})` : '';
    case 'ha_entity': return c.entityId || haLookup(c.server)?.name || 'Home Assistant';
    case 'minecraft': return c.host ? `${c.host}${c.port ? `:${c.port}` : ''}` : '';
    case 'snmp': return c.host ? `${c.host}${c.port && Number(c.port) !== 161 ? `:${c.port}` : ''}` : '';
    case 'zabbix': return c.host || (c.hostId ? `host ${c.hostId}` : zabbixHub().find(c.server)?.name ?? 'Zabbix API');
    case 'push': return 'push';
    default: return '';
  }
}

export function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/**
 * Scheduling and hierarchy logic.
 *
 * Every monitor runs on its own interval, but a check only touches the
 * network when the monitor's parents are up ("the gate is open"). When a
 * monitor fails we first re-check its parents, so the alert is always raised
 * on the highest failing monitor, and everything beneath it is marked
 * BLOCKED and listed in that single alert instead of alerting separately.
 */
// How many checks run at once, per kind. Checking everything below a
// monitor that just came back (or everything at startup) at once starved the
// CPU on small hosts: SNMP replies weren't read before their timeout, so
// healthy devices went down, and alerts sent meanwhile timed out. The rest
// wait their turn; a check's timeout starts when it runs.
// Zabbix checks mostly wait for a shared API call (src/zabbix.js batches
// them), so many run at once.
export const CONCURRENCY = { snmp: 4, zabbix: 200, other: 16 };

export class Engine {
  constructor({ store, checkers, notify, now = Date.now, schedule = setTimeout, cancel = clearTimeout, concurrency = CONCURRENCY, jitter = Math.random }) {
    this.store = store;
    this.checkers = checkers;
    this.notify = notify;
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
    this.monitors = new Map();
    this.supplier = new Map(); // monitor id -> the source monitor that supplies it (supplierMap)
    this.supplies = new Map(); // source monitor id -> the monitors it supplies
    this.runtime = new Map();
    this.graph = new Graph([], []);
    this.version = 1;
    this.pending = new Set();
    this.pruneTimer = null;
    this.thinTimer = null;
    this.thinnedAt = null; // when #thin last ran: later runs only look at what aged since
    // Value problems: `${problemId}:${monitorId}` -> { problemId, monitorId,
    // state: 'open' | 'ok' | 'unknown', since, value, hits }. Loaded once.
    this.pstate = null;
    this.resourcesAt = new Map(); // monitor id -> when its resources were last kept
    // check slots: per pool, how many run and who waits (urgent ones first)
    this.pools = Object.fromEntries(Object.entries(concurrency).map(([k, max]) => [k, { max, running: 0, urgent: [], normal: [] }]));
    this.jitter = jitter;
  }

  // ---- lifecycle ----------------------------------------------------------

  async start() {
    this.reload();
    // Initial sweep, top of the hierarchy first, one level at a time.
    const levels = this.graph.levels();
    const byLevel = [];
    for (const [id, l] of levels) (byLevel[l] ||= []).push(id);
    for (const ids of byLevel) {
      if (ids) await Promise.all(ids.map((id) => this.check(id)));
    }
    this.#prune();
    this.#track(this.thinResources({ full: true }).finally(() => this.#scheduleThin()));
  }

  stop() {
    this.stopped = true;
    for (const rt of this.runtime.values()) this.cancel(rt.timer);
    this.cancel(this.pruneTimer);
    this.cancel(this.thinTimer);
  }

  // Wait for fire-and-forget work (cascades, notifications). Used by tests.
  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  #track(promise) {
    const p = Promise.resolve(promise).catch((err) => log.error('Background task failed:', err));
    this.pending.add(p);
    p.finally(() => this.pending.delete(p));
    return p;
  }

  // Re-read monitors and edges after any configuration change. `changed`
  // monitors are re-evaluated straight away (their gate may have moved).
  // `by`: who made the change, named in the events it logs ("Paused by …").
  reload(changed = [], { by = null } = {}) {
    this.watchCache = null;
    const list = this.store.listMonitors();
    const fresh = new Map(list.map((m) => [m.id, m]));
    const added = [];
    for (const [id, rt] of this.runtime) {
      if (!fresh.has(id)) {
        this.cancel(rt.timer);
        this.runtime.delete(id);
      }
    }
    for (const m of list) {
      if (this.runtime.has(m.id)) continue;
      const beats = this.store.recentHeartbeats(m.id, BEAT_BUFFER);
      const last = beats[beats.length - 1];
      this.runtime.set(m.id, {
        status: last ? last.status : null,
        msg: last?.msg ?? '',
        ping: last?.ping ?? null,
        lastCheck: last?.time ?? 0,
        lastProbe: 0,
        retries: 0,
        downSince: last?.status === DOWN ? last.time : null,
        downBeats: 0,
        timer: null,
        inflight: null,
        push: null,
        beats: beats.map((b) => [b.time, b.status, b.ping]),
        hours: [], // [hour, up, down, pingSum, pingN] for the last 24h, oldest first
        since: null, // when its current status began ("up for 3d")
        pausedAt: null, // when it was paused
        afterPause: false, // resumed: log the first check's result as an event
      });
      added.push(m.id);
    }
    this.#loadHours(added);
    this.#loadSince(added);
    // Pausing logs an event; resuming makes the next check's result one.
    for (const m of list) {
      const was = this.monitors.get(m.id);
      if (!was || was.active === m.active) continue;
      const rt = this.runtime.get(m.id);
      if (!m.active) {
        rt.pausedAt = this.now();
        this.store.addHeartbeat({ monitorId: m.id, status: PAUSED, time: rt.pausedAt, ping: null, msg: by ? `Paused by ${by}` : 'Paused', important: true });
      } else {
        rt.pausedAt = null;
        rt.since = null;
        rt.afterPause = true;
      }
    }
    this.monitors = fresh;
    if (!this.pstate) this.pstate = new Map(this.store.listProblemState().map((x) => [`${x.problemId}:${x.monitorId}`, { ...x, hits: 0 }]));
    for (const [key, x] of this.pstate) if (!fresh.has(x.monitorId)) this.pstate.delete(key);
    this.graph = new Graph(list.map((m) => m.id), this.store.listEdges());
    this.supplier = supplierMap(list);
    this.supplies = new Map();
    for (const [id, src] of this.supplier) this.supplies.set(src, [...(this.supplies.get(src) ?? []), id]);
    // loaded blocked while its source is down: that's why (it isn't kept)
    for (const id of added) {
      const rt = this.runtime.get(id);
      if (rt.status === BLOCKED && this.#supplierDown(id) && this.gateOpen(id)) {
        rt.unsupplied = true;
        // its down alert still unanswered: found down again later is the same outage
        if (this.store.openEpisode(id)) rt.quietDown = true;
      }
    }
    for (const m of list) if (!m.active || m.type === 'group') this.cancel(this.runtime.get(m.id).timer);
    this.version++;
    for (const id of changed) this.#track(this.refresh(id));
  }

  // Mark UI-visible state as changed without touching any monitor (e.g. an
  // icon finished downloading).
  touch() {
    this.watchCache = null;
    this.version++;
  }

  // Re-evaluate a monitor now. Groups and paused monitors have no check of
  // their own, so refresh whatever sits underneath them instead.
  async refresh(id, seen = new Set()) {
    if (seen.has(id)) return;
    seen.add(id);
    const m = this.monitors.get(id);
    if (!m) return;
    if (this.#isPassThrough(m)) {
      await Promise.all(this.graph.childrenOf(id).map((c) => this.refresh(c, seen)));
    } else {
      await this.check(id, { urgent: true, fresh: true }); // someone just asked for it
    }
  }

  // ---- gating -------------------------------------------------------------

  #isPassThrough(m) {
    return m.type === 'group' || !m.active;
  }

  // How a parent looks to its children: 'up' | 'pending' | 'down'.
  // Groups and paused monitors are transparent and inherit their own gate.
  parentState(id) {
    const m = this.monitors.get(id);
    if (!m) return 'up';
    if (this.#isPassThrough(m)) return this.gateState(id);
    const rt = this.runtime.get(id);
    const s = rt.status;
    // its source is down: it can't be read, which says nothing about what's
    // under it, so it's transparent like a group
    if (s === BLOCKED && rt.unsupplied) return this.gateState(id);
    if (s === DOWN || s === BLOCKED) return 'down';
    if (s === PENDING) return 'pending';
    return 'up';
  }

  // Whether a monitor's parents allow it to be checked. parentMode 'all'
  // (default) needs every parent up; 'any' needs at least one (redundant
  // paths, e.g. two WAN links).
  gateState(id) {
    const parents = this.graph.parentsOf(id);
    if (!parents.length) return 'up';
    const states = parents.map((p) => this.parentState(p));
    const m = this.monitors.get(id);
    if (m?.parentMode === 'any') {
      if (states.includes('up')) return 'up';
      if (states.includes('pending')) return 'pending';
      return 'down';
    }
    if (states.includes('down')) return 'down';
    if (states.includes('pending')) return 'pending';
    return 'up';
  }

  gateOpen(id) {
    return this.gateState(id) !== 'down';
  }

  // The highest DOWN monitors upstream of `id` – the real reason it's blocked.
  rootCauses(id) {
    return this.graph.ancestors(id).filter((a) => {
      const m = this.monitors.get(a);
      return m && !this.#isPassThrough(m) && this.runtime.get(a).status === DOWN && this.gateOpen(a);
    });
  }

  // Real (checkable) parents to re-probe, looking through groups/paused.
  #probeTargets(id, out = new Set()) {
    for (const p of this.graph.parentsOf(id)) {
      const m = this.monitors.get(p);
      if (!m) continue;
      if (this.#isPassThrough(m)) {
        this.#probeTargets(p, out);
        continue;
      }
      const rt = this.runtime.get(p);
      if (rt.unsupplied) {
        this.#probeTargets(p, out);
        continue;
      }
      if (rt.status === DOWN || rt.status === BLOCKED) continue;
      if (this.now() - Math.max(rt.lastCheck, rt.lastProbe) < PROBE_FRESHNESS_MS) continue;
      out.add(p);
    }
    return out;
  }

  // Before declaring `id` down, re-check its parents. Returns the resulting
  // gate state: 'down' means something upstream is the real problem.
  async #verifyUpstream(id) {
    const targets = [...this.#probeTargets(id)];
    for (const p of targets) this.runtime.get(p).lastProbe = this.now();
    await Promise.all(targets.map((p) => this.check(p, { urgent: true })));
    return this.gateState(id);
  }

  // ---- sources ------------------------------------------------------------

  // Whether the source that supplies `id` is down (or blocked): then it
  // can't be read. A paused source doesn't count.
  #supplierDown(id) {
    const src = this.supplier?.get(id);
    const sm = src == null ? null : this.monitors.get(src);
    if (!sm || !sm.active) return false;
    const s = this.runtime.get(src)?.status;
    return s === DOWN || s === BLOCKED;
  }

  // Before calling a supplied monitor down, re-check its source: its failing
  // is the likeliest reason (Zabbix's API stopped answering), so even a
  // source checked a moment ago is asked again (at most once a second, which
  // the hosts failing together share). → 'down' | 'pending' | 'up'.
  async #verifySupplier(id) {
    const src = this.supplier?.get(id);
    const rt = src == null ? null : this.runtime.get(src);
    if (!rt || !this.monitors.get(src)?.active) return 'up';
    if (rt.status !== DOWN && rt.status !== BLOCKED && this.now() - Math.max(rt.lastCheck, rt.lastProbe) >= SUPPLIER_FRESHNESS_MS) {
      rt.lastProbe = this.now();
      await this.check(src, { urgent: true });
    }
    if (this.#supplierDown(id)) return 'down';
    return rt.status === PENDING ? 'pending' : 'up';
  }

  // `id` can't be read because its source is down: Source down (BLOCKED,
  // flagged), no alert of its own (the source's lists it), and what's under
  // it is checked as usual (it may have been blocked by this one being down).
  #setUnsupplied(id) {
    const m = this.monitors.get(id);
    const rt = this.runtime.get(id);
    const src = this.monitors.get(this.supplier.get(id));
    if (!m || !rt || !src) return;
    const was = rt.status === BLOCKED && rt.unsupplied;
    // down (and alerted) before: found down again once the source is back,
    // that's the same outage, not a new alert
    if (rt.status === DOWN) rt.quietDown = true;
    rt.retries = 0;
    rt.downSince = null;
    this.#record(m, BLOCKED, { msg: `Source down: ${src.name} can’t be read` }, !was, { unsupplied: true });
    if (!was) this.#cascade(id);
  }

  // The source `id` just went down or got blocked: what it supplies can't be
  // read now (unless already blocked by its own upstream).
  #unsupplyAll(id) {
    for (const s of this.supplies?.get(id) ?? []) {
      const m = this.monitors.get(s);
      const rt = this.runtime.get(s);
      if (!m?.active || !rt || rt.unsupplied || !this.gateOpen(s)) continue;
      this.#setUnsupplied(s);
    }
  }

  // ---- checking -----------------------------------------------------------

  // `urgent`: someone is waiting on it (Check now, an edit, a child about to
  // go down): it goes ahead of routine checks, also if already waiting.
  // `fresh`: it must start from now (an edit, Check now): a check already
  // running went out with what it had (the old address), so another follows.
  check(id, { urgent = false, fresh = false } = {}) {
    const rt = this.runtime.get(id);
    if (!rt) return Promise.resolve();
    if (!rt.inflight) {
      rt.inflight = this.#doCheck(id, urgent).finally(() => {
        rt.inflight = null;
      });
    } else if (rt.waiting) {
      if (urgent) this.#hurry(rt.waiting); // it reads the monitor when its turn comes
    } else if (fresh) {
      rt.again ??= rt.inflight.then(() => {
        rt.again = null;
        return this.check(id, { urgent: true });
      });
      return rt.again;
    }
    return rt.inflight;
  }

  // A slot to run a check in; resolves to its release function.
  #slot(m, rt, urgent) {
    const pool = this.pools[m.type === 'snmp' ? 'snmp' : m.type === 'zabbix' && this.pools.zabbix ? 'zabbix' : 'other'];
    if (!pool) return Promise.resolve(() => {});
    const release = () => {
      const next = pool.urgent.shift() ?? pool.normal.shift();
      if (next) next.go();
      else pool.running--;
    };
    if (pool.running < pool.max) {
      pool.running++;
      return Promise.resolve(release);
    }
    return new Promise((resolve) => {
      const entry = { pool, urgent, go: () => { rt.waiting = null; resolve(release); } };
      rt.waiting = entry;
      (urgent ? pool.urgent : pool.normal).push(entry);
    });
  }

  #hurry(entry) {
    if (entry.urgent) return;
    const i = entry.pool.normal.indexOf(entry);
    if (i < 0) return;
    entry.pool.normal.splice(i, 1);
    entry.urgent = true;
    entry.pool.urgent.push(entry);
  }

  // Checks waiting for a slot, per pool (for the log and tests).
  get queued() {
    return Object.fromEntries(Object.entries(this.pools).map(([k, p]) => [k, p.urgent.length + p.normal.length]));
  }

  async #doCheck(id, urgent = false) {
    let m = this.monitors.get(id);
    if (!m || this.#isPassThrough(m)) return;
    const rt = this.runtime.get(id);
    this.cancel(rt.timer);
    try {
      if (!this.gateOpen(id)) {
        this.#setBlocked(id);
        return;
      }
      if (this.#supplierDown(id)) {
        this.#setUnsupplied(id);
        return;
      }
      let result;
      let watching;
      const release = m.type === 'push' ? () => {} : await this.#slot(m, rt, urgent);
      try {
        // things may have changed while it waited for a slot
        m = this.monitors.get(id);
        if (!m || this.#isPassThrough(m)) return;
        if (!this.gateOpen(id)) {
          this.#setBlocked(id);
          return;
        }
        if (this.#supplierDown(id)) {
          this.#setUnsupplied(id);
          return;
        }
        watching = this.#watching(m);
        result = await this.#runChecker(m, probeOids(watching));
      } finally {
        release();
      }
      if (!this.monitors.has(id) || !this.monitors.get(id).active) return;
      // What the check collected (SNMP), kept as the monitor's latest snapshot;
      // a failed check leaves the last one in place.
      if (result.data) {
        this.store.setMonitorData(id, result.data, this.now());
        this.#keepResources(m, result.data);
      }
      // A parent (or its source) may have gone down while we were waiting on the network.
      if (!this.gateOpen(id)) {
        this.#setBlocked(id);
        return;
      }
      if (this.#supplierDown(id)) {
        this.#setUnsupplied(id);
        return;
      }
      if (result.ok) {
        this.#onUp(m, result);
        this.#evaluateProblems(m, result, watching);
      } else await this.#onFailure(m, result);
    } catch (err) {
      log.error(`Check of "${m.name}" crashed:`, err);
    } finally {
      this.#scheduleNext(id);
    }
  }

  async #runChecker(m, probe = []) {
    if (m.type === 'push') {
      const push = this.runtime.get(m.id).push;
      if (push && this.now() - push.time <= m.interval * 1000) return push.result;
      return { ok: false, msg: `No push received in the last ${m.interval}s` };
    }
    const fn = this.checkers[m.type];
    if (!fn) return { ok: false, msg: `Unknown monitor type "${m.type}"` };
    let timer;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, msg: `Timed out after ${m.timeout}s` }), (m.timeout + 5) * 1000);
    });
    try {
      const previous = this.store.getMonitorData?.(m.id)?.data ?? null;
      return await Promise.race([Promise.resolve().then(() => fn(m, { previous, probe })), guard]);
    } catch (err) {
      return { ok: false, msg: err.message || String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  #scheduleNext(id) {
    const m = this.monitors.get(id);
    const rt = this.runtime.get(id);
    if (!m || !rt || this.#isPassThrough(m)) return;
    this.cancel(rt.timer);
    const delay = rt.status === PENDING ? m.retryInterval : m.interval;
    // ±5%, so monitors with the same interval drift apart instead of all
    // checking in the same second, every interval
    rt.timer = this.schedule(() => this.check(id), delay * 1000 * (0.95 + 0.1 * this.jitter()));
  }

  #record(m, status, result, important, { unsupplied = false } = {}) {
    const rt = this.runtime.get(m.id);
    const time = this.now();
    rt.unsupplied = status === BLOCKED && unsupplied;
    if (status !== rt.status || rt.since == null) rt.since = time;
    // the first real result after a resume goes in the events, after "Paused"
    if (rt.afterPause && status !== PENDING) {
      important = true;
      rt.afterPause = false;
    }
    const ping = status === UP ? result.ping ?? null : null;
    this.store.addHeartbeat({ monitorId: m.id, status, time, ping, msg: result.msg ?? '', important });
    rt.status = status;
    rt.msg = result.msg ?? '';
    rt.ping = ping;
    rt.lastCheck = time;
    rt.beats.push([time, status, ping]);
    this.#countHour(rt, time, status, ping);
    if (rt.beats.length > BEAT_BUFFER) rt.beats.splice(0, rt.beats.length - BEAT_BUFFER);
    this.version++;
  }

  #onUp(m, result) {
    const rt = this.runtime.get(m.id);
    const prev = rt.status;
    rt.quietDown = false;
    rt.retries = 0;
    rt.downBeats = 0;
    this.#record(m, UP, result, prev !== UP);
    // Back up after a down alert: also when it was blocked in between (its
    // parent went down after it did), or the add-on restarted. The alert log
    // says whether its last down alert has been answered yet.
    const episode = prev === UP ? null : this.store.openEpisode(m.id);
    if (prev === DOWN || episode) {
      const since = episode?.since ?? rt.downSince;
      rt.downSince = null;
      this.#track(this.#sendRecovery(m, since ? this.now() - since : 0));
    }
    if (prev === DOWN || prev === BLOCKED || prev === null) {
      this.#cascade(m.id);
      // a source back: read what it supplies again now
      for (const s of this.supplies?.get(m.id) ?? []) if (this.runtime.get(s)?.unsupplied) this.#track(this.check(s));
    }
  }

  // A monitor just came back: check the next level down now rather than
  // waiting for their intervals. Each of those cascades further when it
  // comes up, so recovery flows down the hierarchy one level at a time.
  #cascade(id) {
    for (const c of this.graph.childrenOf(id)) {
      const m = this.monitors.get(c);
      if (!m) continue;
      if (this.#isPassThrough(m)) {
        this.#cascade(c);
        continue;
      }
      const s = this.runtime.get(c).status;
      if (s === BLOCKED || s === null) this.#track(this.check(c));
    }
  }

  async #onFailure(m, result) {
    const rt = this.runtime.get(m.id);
    if (rt.status !== DOWN && rt.retries < m.retries) {
      rt.retries++;
      this.#record(m, PENDING, { msg: `${result.msg} (retry ${rt.retries}/${m.retries})` }, false);
      return;
    }

    if (rt.status !== DOWN) {
      const upstream = await this.#verifyUpstream(m.id);
      if (upstream === 'down') {
        this.#setBlocked(m.id);
        return;
      }
      if (upstream === 'pending') {
        // A parent is failing but not confirmed yet; hold off so we alert
        // on the parent rather than this monitor.
        this.#record(m, PENDING, { msg: `${result.msg} (waiting on upstream)` }, false);
        return;
      }
      // its source may be what failed (Zabbix's API, Home Assistant)
      const supply = await this.#verifySupplier(m.id);
      if (supply === 'down') {
        this.#setUnsupplied(m.id);
        return;
      }
      if (supply === 'pending') {
        this.#record(m, PENDING, { msg: `${result.msg} (waiting on its source)` }, false);
        return;
      }
    }

    if (rt.status === DOWN) {
      this.#record(m, DOWN, result, false);
      rt.downBeats++;
      if (m.resendInterval > 0 && rt.downBeats % m.resendInterval === 0) {
        this.#track(this.#sendDown(m, result, this.#affectedBy(m.id), true));
      }
      return;
    }

    rt.retries = 0;
    rt.downBeats = 0;
    rt.downSince = this.now();
    this.#record(m, DOWN, result, true);
    this.#blockDescendants(m.id);
    this.#unsupplyAll(m.id);
    if (rt.quietDown) {
      // still down from before its source went: its first alert stands (and
      // its recovery answers that one)
      rt.quietDown = false;
      rt.downSince = this.store.openEpisode(m.id)?.since ?? rt.downSince;
      return;
    }
    this.#track(this.#sendDown(m, result, this.#affectedBy(m.id), false));
  }

  #setBlocked(id) {
    const m = this.monitors.get(id);
    const rt = this.runtime.get(id);
    if (!m || !rt) return;
    const wasBlocked = rt.status === BLOCKED;
    const causes = this.rootCauses(id).map((c) => this.monitors.get(c).name);
    rt.retries = 0;
    rt.downSince = null;
    this.#record(m, BLOCKED, { msg: causes.length ? `Upstream down: ${causes.join(', ')}` : 'Upstream down' }, !wasBlocked);
    if (!wasBlocked) this.#blockDescendants(id);
    this.#unsupplyAll(id);
  }

  // Mark everything downstream whose gate is now closed as BLOCKED, without
  // checking it. Ordered by level so each node sees its parents' new state.
  #blockDescendants(id) {
    const levels = this.graph.levels();
    const desc = this.graph.descendants(id).sort((a, b) => levels.get(a) - levels.get(b));
    for (const d of desc) {
      const m = this.monitors.get(d);
      if (!m || this.#isPassThrough(m)) continue;
      const rt = this.runtime.get(d);
      if (rt.status === BLOCKED || this.gateOpen(d)) continue;
      const causes = this.rootCauses(d).map((c) => this.monitors.get(c).name);
      rt.retries = 0;
      rt.downSince = null;
      this.#record(m, BLOCKED, { msg: `Upstream down: ${causes.join(', ') || 'unknown'}` }, true);
      this.#unsupplyAll(d);
    }
  }

  // Downstream monitors that are cut off by `id` being down, then what it
  // supplies (a source) that can't be read now.
  #affectedBy(id) {
    const tree = this.graph
      .subtree(id, (d) => {
        const m = this.monitors.get(d);
        return m && m.active && !this.gateOpen(d);
      }, (d) => this.monitors.get(d)?.name ?? '')
      .map(({ id: d, depth }) => ({ id: d, name: this.monitors.get(d).name, depth }));
    // a source down or blocked by this: what it supplies, under it
    const listed = new Set(tree.map((x) => x.id));
    const out = [];
    for (const x of [{ id, depth: 0 }, ...tree]) {
      out.push(x);
      for (const s of (this.supplies?.get(x.id) ?? []).filter((c) => !listed.has(c) && this.runtime.get(c)?.unsupplied).sort((a, b) => this.monitors.get(a).name.localeCompare(this.monitors.get(b).name))) {
        listed.add(s);
        out.push({ id: s, name: this.monitors.get(s).name, depth: x.depth + 1 });
      }
    }
    return out.slice(1);
  }

  // ---- value problems -----------------------------------------------------

  // The value problems that watch `m`: in their scope, and one of their
  // readings fits it. Every check of every monitor asks, so the definitions,
  // their scope tests and the tag map are kept until the configuration
  // changes (reload(), touch(), forgetProblem() drop them).
  #watching(m) {
    if (!readable(m)) return [];
    if (!this.watchCache) {
      const problems = this.store.listProblems().filter((p) => p.kind === 'value');
      const tags = problems.length ? this.store.listTags() : [];
      this.watchCache = {
        list: problems.map((p) => ({ p, test: watcher(p, tags) })),
        tagMap: problems.length ? this.store.monitorTagMap() : new Map(),
      };
    }
    const { list, tagMap } = this.watchCache;
    if (!list.length) return [];
    const mine = tagMap.get(m.id) ?? [];
    return list.filter((x) => x.test(m, mine)).map((x) => x.p);
  }

  #saveState(x) {
    this.store.setProblemState(x);
    this.version++;
  }

  // After a successful check: open, update or clear each problem watching `m`.
  // A problem opens after `checks` hits in a row; a value the device stops
  // answering leaves an open problem open (we can't tell it cleared).
  #evaluateProblems(m, result, watching) {
    const now = this.now();
    const ids = new Set(watching.map((p) => p.id));
    for (const [key, x] of this.pstate) {
      if (x.monitorId !== m.id || ids.has(x.problemId)) continue;
      this.pstate.delete(key); // not watched any more: forget it quietly
      this.store.deleteProblemState(x.problemId, m.id);
      this.version++;
    }
    for (const p of watching) {
      // the probe itself failed: no news either way
      if (m.type === 'snmp' && !result.probe && p.config.readings.some((r) => r.source === 'oid')) continue;
      const r = evaluate(p, result, m, this.now());
      const key = `${p.id}:${m.id}`;
      let x = this.pstate.get(key);
      if (!x) {
        x = { problemId: p.id, monitorId: m.id, state: null, since: now, value: '', hits: 0 };
        this.pstate.set(key, x);
      }
      x.reading = r.reading ?? null; // which reading answered (memory only)
      const was = x.state;
      if (r.state === 'open') {
        x.hits++;
        if (was === 'open') {
          if (x.value !== r.value) this.#saveState(Object.assign(x, { value: r.value }));
        } else if (x.hits >= (p.config.checks ?? 1)) {
          this.#saveState(Object.assign(x, { state: 'open', since: now, value: r.value }));
          this.#track(this.#sendProblem(m, p, x, true));
        } else if (was !== 'ok' || x.value !== r.value) {
          // not yet: still ok as far as anyone is told
          this.#saveState(Object.assign(x, { state: 'ok', since: was === 'ok' ? x.since : now, value: r.value }));
        }
        continue;
      }
      x.hits = 0;
      if (was === 'open' && r.state === 'unknown') continue;
      if (was === 'open') {
        const openFor = now - x.since;
        this.#saveState(Object.assign(x, { state: 'ok', since: now, value: r.value }));
        this.#track(this.#sendProblem(m, p, x, false, openFor));
      } else if (was !== r.state || x.value !== r.value) {
        this.#saveState(Object.assign(x, { state: r.state, since: was === r.state ? x.since : now, value: r.value }));
      }
    }
  }

  // Forget a deleted problem's state (the store cascades on its own).
  forgetProblem(problemId) {
    this.watchCache = null;
    for (const [key, x] of this.pstate ?? []) if (x.problemId === problemId) this.pstate.delete(key);
    this.version++;
  }

  // State per watched monitor, for the Problems page: [{ problemId, monitorId, state, since, value }].
  problemState() {
    return [...(this.pstate?.values() ?? [])].map(({ hits, ...x }) => x);
  }

  // Everything unresolved: monitors that are down (the root causes; blocked
  // ones are listed in those alerts) and open value problems. `stale` means
  // the monitor isn't up, so the value is the last one read.
  openProblems() {
    const problems = this.store.listProblems();
    const byId = new Map(problems.map((p) => [p.id, p]));
    const down = problems.find((p) => p.kind === 'down');
    const tags = this.store.listTags();
    const tagMap = this.store.monitorTagMap();
    const out = [];
    for (const m of this.monitors.values()) {
      const rt = this.runtime.get(m.id);
      if (!m.active || m.type === 'group' || rt.status !== DOWN || !down) continue;
      out.push({ problemId: down.id, monitorId: m.id, severity: 'severe', since: rt.downSince ?? rt.lastCheck, value: rt.msg });
    }
    for (const x of this.pstate?.values() ?? []) {
      const p = byId.get(x.problemId);
      const m = this.monitors.get(x.monitorId);
      if (x.state !== 'open' || !p || !m?.active || !watches(p, m, tagMap.get(m.id) ?? [], tags)) continue;
      out.push({ problemId: p.id, monitorId: m.id, severity: p.severity, since: x.since, value: x.value, stale: this.runtime.get(m.id).status !== UP });
    }
    return out;
  }

  // Everything below `id` (active), for a problem that lists its downstream.
  #downstreamOf(id) {
    return this.graph
      .subtree(id, (d) => this.monitors.get(d)?.active, (d) => this.monitors.get(d)?.name ?? '')
      .map(({ id: d, depth }) => ({ id: d, name: this.monitors.get(d).name, depth }));
  }

  // Each compose* gives the alert's title, its plain-text message, and the
  // same details as `facts` ([{ key, label, value }]) for providers that lay
  // them out themselves (Google Chat's card).
  composeProblem(m, p, x, opened, openFor = 0, affected = []) {
    const title = opened ? `${SEVERITIES[p.severity].label}: ${m.name} – ${p.name}` : `Resolved: ${m.name} – ${p.name}`;
    const facts = [{ key: 'value', label: 'Value', value: x.value || 'unknown' }];
    const target = describeTarget(m);
    if (target) facts.push({ key: 'target', label: 'Target', value: target });
    if (!opened) facts.push({ key: 'duration', label: 'Lasted', value: formatDuration(openFor) });
    facts.push({ key: 'time', label: 'Time', value: this.#formatTime(this.now()) });
    const lines = opened
      ? [`${p.name} on ${m.name}.`, '', `Value: ${x.value || 'unknown'}`]
      : [`${p.name} cleared on ${m.name} after ${formatDuration(openFor)}.`, '', `Value: ${x.value || 'unknown'}`];
    if (target) lines.push(`Target: ${target}`);
    lines.push(`Time: ${this.#formatTime(this.now())}`);
    if (affected.length) {
      lines.push('', `${opened ? 'Downstream monitors' : 'Downstream monitors it covered'} (${affected.length}):`);
      for (const a of affected) lines.push(`${'-'.repeat(a.depth)} ${a.name}`);
    }
    return { title, message: lines.join('\n'), facts };
  }

  async #sendProblem(m, p, x, opened, openFor) {
    const affected = p.config.downstream ? this.#downstreamOf(m.id) : [];
    const composed = this.composeProblem(m, p, x, opened, openFor, affected);
    (opened && p.severity !== 'info' ? log.warn : log.info)(composed.title);
    await this.#dispatch(m, opened ? 'problem' : 'resolved', composed, affected, p);
  }

  // ---- push monitors ------------------------------------------------------

  async receivePush(token, { status, msg, ping } = {}) {
    const stored = this.store.getMonitorByPushToken(token);
    const m = stored && this.monitors.get(stored.id);
    if (!m || m.type !== 'push') return { found: false };
    if (!m.active) return { found: true, ok: false, msg: 'Monitor is paused' };
    const ok = status !== 'down';
    this.runtime.get(m.id).push = {
      time: this.now(),
      result: { ok, msg: msg || (ok ? 'Push received' : 'Push reported down'), ping: ping != null ? Number(ping) : null },
    };
    await this.check(m.id);
    return { found: true, ok: true };
  }

  // ---- alerts -------------------------------------------------------------

  // The channels the notification rules pick for this alert. Down, its
  // reminders and up belong to the built-in "down" problem; a resolved alert
  // goes out unless its problem has them off, and also goes wherever the
  // alerts it answers went: the rules may not pick those channels for it
  // (one that matched through the monitors a down alert listed, which are
  // no longer cut off), and whoever was told it broke should hear it's fixed.
  #channelsFor(m, kind, affected, problem) {
    problem ??= this.store.listProblems().find((p) => p.kind === 'down');
    if (!problem || ((kind === 'up' || kind === 'resolved') && problem.config.recovery === false)) return [];
    const tagMap = this.store.monitorTagMap();
    const { channelIds } = matchRules(
      { rules: this.store.listRules(), tags: this.store.listTags(), tagsOf: (id) => tagMap.get(id) ?? [] },
      { problemId: problem.id, severity: problem.severity, monitorId: m.id, affectedIds: affected.map((a) => a.id) },
    );
    const ids = new Set(channelIds);
    if (kind === 'up' || kind === 'resolved') {
      const episode = kind === 'up'
        ? this.store.openEpisode(m.id)
        : this.store.openEpisode(m.id, { opened: 'problem', closed: 'resolved', problemId: problem.id });
      for (const id of episode?.channelIds ?? []) ids.add(id);
    }
    return this.store.listNotifications().filter((n) => n.active && ids.has(n.id));
  }

  #formatTime(t) {
    return new Date(t).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' });
  }

  composeDown(m, result, affected, reminder = false) {
    const verb = UNREACHABLE_TYPES.has(m.type) ? 'is unreachable' : 'is down';
    const title = `${reminder ? 'Reminder' : 'Alert'}: ${m.name} ${verb}`;
    const lines = [`${m.name} ${verb}.`, ''];
    const facts = [];
    const target = describeTarget(m);
    if (target && target !== 'push') facts.push({ key: 'target', label: 'Target', value: target });
    facts.push({ key: 'reason', label: 'Reason', value: result.msg || 'unknown' });
    facts.push({ key: 'time', label: 'Time', value: this.#formatTime(this.now()) });
    for (const f of facts) lines.push(`${f.label}: ${f.value}`);
    if (affected.length) {
      lines.push('', `Other affected monitors (${affected.length}):`);
      for (const a of affected) lines.push(`${'-'.repeat(a.depth)} ${a.name}`);
    }
    return { title, message: lines.join('\n'), facts };
  }

  composeUp(m, downFor, resuming) {
    const title = `Resolved: ${m.name} is back up`;
    const facts = [
      { key: 'duration', label: 'Down for', value: formatDuration(downFor) },
      { key: 'time', label: 'Time', value: this.#formatTime(this.now()) },
    ];
    const lines = [`${m.name} is up again after ${formatDuration(downFor)} down.`, `Time: ${this.#formatTime(this.now())}`];
    if (resuming.length) {
      lines.push('', `Re-checking downstream monitors (${resuming.length}):`);
      for (const a of resuming) lines.push(`${'-'.repeat(a.depth)} ${a.name}`);
    }
    return { title, message: lines.join('\n'), facts };
  }

  async #sendDown(m, result, affected, reminder) {
    const composed = this.composeDown(m, result, affected, reminder);
    log.warn(composed.title, affected.length ? `(+${affected.length} downstream)` : '');
    await this.#dispatch(m, 'down', { ...composed, reminder }, affected);
  }

  async #sendRecovery(m, downFor) {
    const resuming = this.graph
      .subtree(m.id, (d) => this.runtime.get(d)?.status === BLOCKED, (d) => this.monitors.get(d)?.name ?? '')
      .map(({ id, depth }) => ({ id, name: this.monitors.get(id).name, depth }));
    const composed = this.composeUp(m, downFor, resuming);
    log.info(composed.title);
    await this.#dispatch(m, 'up', composed, resuming);
  }

  // The chain above a monitor, root first, through each one's first parent:
  // where it sits in the falls.
  #upstreamPath(id) {
    const path = [];
    const seen = new Set([id]);
    for (let p = this.graph.parentsOf(id)[0]; p != null && !seen.has(p) && path.length < 12; p = this.graph.parentsOf(p)[0]) {
      seen.add(p);
      path.unshift(this.monitors.get(p)?.name ?? '?');
    }
    return path;
  }

  // A link to the monitor, when Upstream Kuma knows the address people open
  // it at (Settings → General, else the single sign-on public URL).
  #monitorUrl(id) {
    const base = this.store.getSettings().publicUrl || this.store.getSetting('oidc')?.publicUrl || '';
    return base ? `${base.replace(/\/+$/, '')}/#/?focus=${id}&info=${id}` : null;
  }

  async #dispatch(m, kind, { title, message, facts = [], reminder = false }, affected, problem = null) {
    const time = this.now();
    const channels = this.#channelsFor(m, kind, affected, problem);
    const alert = {
      kind,
      title,
      message,
      time,
      monitor: { id: m.id, name: m.name, type: m.type, target: describeTarget(m) },
      affected: affected.map(({ id, name, depth }) => ({ id, name, depth })),
      facts,
      upstream: this.#upstreamPath(m.id),
      url: this.#monitorUrl(m.id),
    };
    if (reminder) alert.reminder = true;
    if (problem) alert.problem = { id: problem.id, name: problem.name, severity: problem.severity };
    // Logged before it's sent (a send may be retried for a few minutes), so
    // the Alerts page shows it at once and a resolved alert can find it.
    const alertId = this.store.logAlert({
      time, monitorId: m.id, kind, title, message, affected: alert.affected,
      delivered: channels.map((c) => ({ id: c.id, name: c.name, pending: true })),
      problemId: problem?.id ?? null, severity: problem?.severity ?? (kind === 'down' ? 'severe' : null),
    });
    this.version++;
    if (!channels.length) return;
    const delivered = await this.notify(channels, alert);
    this.store.setAlertDelivered(alertId, delivered);
    this.version++;
  }

  // ---- state for the UI ---------------------------------------------------

  displayStatus(id, memo = new Map()) {
    if (memo.has(id)) return memo.get(id);
    const m = this.monitors.get(id);
    let s;
    if (!m.active) s = 'paused';
    else if (m.type === 'group') {
      if (!this.gateOpen(id)) s = 'blocked';
      else {
        const kids = this.graph.childrenOf(id).map((c) => this.displayStatus(c, memo));
        s = ['down', 'pending', 'up', 'blocked'].find((x) => kids.includes(x)) || (kids.length ? 'paused' : 'up');
      }
    } else {
      s = STATUS_NAMES[this.runtime.get(id).status] ?? 'pending';
    }
    memo.set(id, s);
    return s;
  }

  // When each monitor's current status began, from the log: its last status
  // change if that's the status it's in now, and when it was paused.
  #loadSince(ids) {
    if (!ids.length) return;
    const wanted = new Set(ids);
    const parts = ids.length > 20 ? [this.store.lastChanges()] : ids.map((id) => this.store.lastChanges(id));
    for (const { changed, paused } of parts) {
      for (const r of changed) {
        const rt = wanted.has(r.id) && this.runtime.get(r.id);
        if (rt && r.status === rt.status) rt.since = r.time;
      }
      for (const r of paused) if (wanted.has(r.id)) this.runtime.get(r.id).pausedAt = r.time;
    }
  }

  // The 24h uptime comes from hourly counts kept in memory: read from the
  // heartbeats once per monitor, then counted as beats are recorded.
  #loadHours(ids) {
    if (!ids.length) return;
    const since = (Math.floor(this.now() / HOUR) - 23) * HOUR;
    const rows = ids.length > 20 ? this.store.uptimeHours(since) : ids.flatMap((id) => this.store.uptimeHours(since, id));
    const wanted = new Set(ids);
    for (const r of rows) {
      if (wanted.has(r.id)) this.runtime.get(r.id).hours.push([r.hour, r.up, r.down, r.pingSum ?? 0, r.pingN]);
    }
  }

  #countHour(rt, time, status, ping) {
    const hour = Math.floor(time / HOUR);
    let b = rt.hours.at(-1);
    if (b?.[0] !== hour) rt.hours.push((b = [hour, 0, 0, 0, 0]));
    if (status === UP) b[1]++;
    if (status === DOWN) b[2]++;
    if (status === UP && ping != null) {
      b[3] += ping;
      b[4]++;
    }
    while (rt.hours[0][0] <= hour - 24) rt.hours.shift();
  }

  #uptime24(rt) {
    const from = Math.floor(this.now() / HOUR) - 23;
    let up = 0, down = 0, pingSum = 0, pingN = 0;
    for (const [hour, u, d, ps, pn] of rt.hours) {
      if (hour < from) continue;
      up += u;
      down += d;
      pingSum += ps;
      pingN += pn;
    }
    return { uptime: up + down ? up / (up + down) : null, avgPing: pingN ? pingSum / pingN : null };
  }

  snapshot() {
    const memo = new Map();
    const monitors = [...this.monitors.values()].map((m) => {
      const rt = this.runtime.get(m.id);
      const u = this.#uptime24(rt);
      return {
        id: m.id,
        name: m.name,
        type: m.type,
        active: m.active,
        description: m.description,
        parentMode: m.parentMode,
        interval: m.interval,
        target: describeTarget(m),
        // a source's monitor for itself (Zabbix without a host, Home Assistant
        // without an entity): Flows draws it as that source's blob
        ...(sourceServer(m) ? { sourceServer: sourceServer(m) } : {}),
        // the source monitor that supplies it, and whether that being down is why it's blocked
        ...(this.supplier.has(m.id) ? { suppliedBy: this.supplier.get(m.id) } : {}),
        ...(rt.unsupplied ? { unsupplied: true } : {}),
        parents: this.graph.parentsOf(m.id),
        children: this.graph.childrenOf(m.id),
        status: this.displayStatus(m.id, memo),
        // when that status began (a group's comes from its contents: none)
        since: !m.active ? rt.pausedAt : m.type === 'group' ? null : rt.since,
        msg: rt.msg,
        ping: rt.ping,
        lastCheck: rt.lastCheck,
        beats: m.type === 'group' ? [] : rt.beats.slice(-40),
        uptime24: u.uptime,
        avgPing24: u.avgPing,
      };
    });
    return { version: this.version, monitors, open: this.openProblems() };
  }

  // The Resources card's values, for its charts: at most once a minute
  // (a little less, so a check every minute with jitter isn't skipped).
  #keepResources(m, data) {
    const now = this.now();
    if (now - (this.resourcesAt.get(m.id) ?? 0) < RESOURCE_EVERY * 0.9) return;
    const values = resourceValues(m.type, data);
    if (!values) return;
    this.resourcesAt.set(m.id, now);
    this.store.addResources(m.id, now, values, Math.max(RESOURCE_EVERY, m.interval * 1000));
  }

  // Settings saved a new curve: thin everything to it, in the background.
  rethin() {
    return this.#track(this.thinResources({ full: true }));
  }

  #scheduleThin() {
    if (this.stopped) return;
    this.thinTimer = this.schedule(() => this.#track(this.thinResources().finally(() => this.#scheduleThin())), 3600 * 1000);
  }

  // Thin resource history to the settings' curve (retention.js): delete
  // what's past its end, and merge rows into one per band's span once they
  // are old enough for it (whole spans only), keeping average, lowest,
  // highest and how many values. Later runs only look at what has aged into
  // a band since the last; `full` (startup, a new curve) looks at all of it.
  // In 6-hour slices with a breath between, like the prune.
  async thinResources({ full = false } = {}) {
    let curve;
    try {
      curve = normalizeCurve(this.store.getSettings().resourceHistory);
    } catch {
      curve = DEFAULT_CURVE;
    }
    const now = this.now();
    const since = full ? null : this.thinnedAt;
    this.thinnedAt = now;
    const breathe = () => new Promise((resolve) => setImmediate(resolve));
    let gone = 0;
    for (let k = PRUNE_BATCH; k === PRUNE_BATCH; gone += k) {
      if (this.stopped) return;
      k = this.store.pruneResources(now - endDay(curve) * DAY, PRUNE_BATCH);
      if (k === PRUNE_BATCH) await breathe();
    }
    let merged = 0;
    const SLICE = 6 * 3600000;
    for (const b of bands(curve)) {
      const span = b.minutes * 60000;
      if (b.minutes <= 1) continue;
      const hi = now - b.from * DAY - ((now - b.from * DAY) % span); // whole spans old enough
      let lo = now - b.to * DAY;
      if (since != null) lo = Math.max(lo, since - b.from * DAY - 2 * span);
      lo -= lo % span;
      for (let a = lo; a < hi; a += SLICE) {
        if (this.stopped) return;
        const z = Math.min(hi, a + SLICE);
        const rows = this.store.resourceRowsFiner(a, z, span);
        if (!rows.length) continue;
        const groups = new Map();
        for (const r of rows) {
          const key = `${r.monitorId}:${r.time - (r.time % span)}`;
          let g = groups.get(key);
          if (!g) groups.set(key, g = { monitorId: r.monitorId, time: r.time - (r.time % span) + span / 2, span, rows: [] });
          g.rows.push(r);
        }
        const out = [...groups.values()].map((g) => ({ ...g, data: mergeResources(g.rows.map((r) => JSON.parse(r.data))) }));
        this.store.replaceResourceRows(rows.map((r) => r.rowid), out);
        merged += rows.length - out.length;
        await breathe();
      }
    }
    if (gone || merged) log.info(`Resource history: thinned ${merged} values${gone ? `, deleted ${gone} older than ${endDay(curve)} days` : ''}`);
  }

  #prune() {
    // In batches, letting checks and requests in between: one DELETE of a
    // day's beats held the whole server up.
    const run = async () => {
      this.pruneTimer = this.schedule(() => this.#track(run()), 6 * 3600 * 1000);
      const { retentionDays } = this.store.getSettings();
      const before = this.now() - Number(retentionDays) * 86400000;
      let n = 0;
      for (let k = PRUNE_BATCH; k === PRUNE_BATCH; n += k) {
        if (this.stopped) return;
        k = this.store.pruneHeartbeats(before, PRUNE_BATCH);
        if (k === PRUNE_BATCH) await new Promise((resolve) => setImmediate(resolve));
      }
      for (let k = PRUNE_BATCH; k === PRUNE_BATCH;) {
        if (this.stopped) return;
        k = this.store.pruneResources(before, PRUNE_BATCH);
        if (k === PRUNE_BATCH) await new Promise((resolve) => setImmediate(resolve));
      }
      this.store.pruneAlerts(before);
      if (n) log.info(`Pruned ${n} heartbeats older than ${retentionDays} days`);
    };
    this.#track(run());
  }
}

// Rows of resource values ({label: number | [avg, min, max, n]}) as one.
export function mergeResources(list) {
  const acc = new Map();
  for (const data of list) {
    for (const [label, v] of Object.entries(data)) {
      const [avg, min, max, n] = Array.isArray(v) ? v : [v, v, v, 1];
      const a = acc.get(label);
      if (!a) acc.set(label, { sum: avg * n, min, max, n });
      else Object.assign(a, { sum: a.sum + avg * n, min: Math.min(a.min, min), max: Math.max(a.max, max), n: a.n + n });
    }
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  return Object.fromEntries([...acc].map(([label, a]) => [label, [r2(a.sum / a.n), a.min, a.max, a.n]]));
}
