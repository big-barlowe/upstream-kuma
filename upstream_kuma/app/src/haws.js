// What a Home Assistant instance says about itself, read over its WebSocket
// API (Node's own WebSocket) by the instance's monitor on each check, best
// effort within a deadline. Extras: Home Assistant answers these only to
// some tokens (the Supervisor's only to an administrator), and nothing
// needs them; the machine's CPU, memory, disks and uptime come from the
// System Monitor integration's sensors instead (hasensors.js).
//   system_health/info   version, install type, OS, arch, database, and on
//                        HA OS / Supervised the board and health
//   supervisor/api       HA OS / Supervised: host (hostname, kernel), OS,
//                        Core and Supervisor versions and updates, Core's
//                        own CPU and memory
// The check itself stays the REST /api/config call.

const WAIT_MS = 4000; // system health's slow values (pending) get this long

// ws:// or wss:// for an instance: under the add-on the Supervisor's proxy
// (http://supervisor/core -> ws://supervisor/core/websocket), else
// <base>/api/websocket.
export function wsUrl(conn) {
  const base = conn.url.replace(/^http/i, 'ws');
  return conn.via === 'addon' ? `${base}/websocket` : `${base}/api/websocket`;
}

// One signed-in connection: call() for a result, subscribe() for events.
export class HaSocket {
  static open(url, token, { timeoutMs = 8000, WebSocketImpl = globalThis.WebSocket } = {}) {
    return new Promise((resolve, reject) => {
      if (!WebSocketImpl) return reject(new Error('this Node.js has no WebSocket'));
      let ws;
      try {
        ws = new WebSocketImpl(url);
      } catch (err) {
        return reject(err);
      }
      const sock = new HaSocket(ws);
      const timer = setTimeout(() => {
        sock.close();
        reject(new Error(`no answer in ${timeoutMs / 1000}s`));
      }, timeoutMs);
      sock.onAuth = (err) => {
        clearTimeout(timer);
        if (err) {
          sock.close();
          reject(err);
        } else resolve(sock);
      };
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`couldn’t connect to ${url.replace(/^(wss?:\/\/[^/]+).*/, '$1')}`));
      });
      ws.addEventListener('message', (e) => sock.#message(e.data, token));
      ws.addEventListener('close', () => sock.#closed());
    });
  }

  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiting = new Map(); // id -> { resolve, reject, onEvent }
  }

  #message(raw, token) {
    let msgs;
    try {
      msgs = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    for (const msg of [].concat(msgs)) {
      if (msg.type === 'auth_required') this.ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      else if (msg.type === 'auth_ok') this.onAuth?.(null);
      else if (msg.type === 'auth_invalid') this.onAuth?.(new Error('the token was refused'));
      else if (msg.type === 'result') {
        const w = this.waiting.get(msg.id);
        if (!w) continue;
        if (!msg.success) {
          this.waiting.delete(msg.id);
          w.reject(Object.assign(new Error(msg.error?.message ?? 'failed'), { code: msg.error?.code }));
        } else if (w.onEvent) w.subscribed?.();
        else {
          this.waiting.delete(msg.id);
          w.resolve(msg.result);
        }
      } else if (msg.type === 'event') this.waiting.get(msg.id)?.onEvent?.(msg.event);
    }
  }

  #closed() {
    for (const w of this.waiting.values()) w.reject(new Error('the connection closed'));
    this.waiting.clear();
  }

  call(msg) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  // Resolves with what `collect(event, done)` hands done(), or rejects;
  // `until` ms at most (then done() with what's there: collect's choice).
  subscribe(msg, collect, until) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      let over = false;
      const done = (value) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => done(collect(null, done)), until);
      this.waiting.set(id, {
        resolve: done,
        reject: (err) => {
          clearTimeout(timer);
          if (!over) reject(err);
          over = true;
        },
        onEvent: (event) => collect(event, done),
      });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

const round = (n, d = 1) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10 ** d) / 10 ** d);
const yesNo = (v) => (v == null ? null : v ? 'yes' : 'no');
const pending = (v) => v && typeof v === 'object' && v.type === 'pending';

// system_health/info: { domain: { key: value } } once 'finish' arrives
// (values still pending then are left out).
function healthCollector() {
  const out = {};
  return (event, done) => {
    if (!event) return out;
    if (event.type === 'initial') {
      for (const [domain, d] of Object.entries(event.data ?? {})) {
        out[domain] = Object.fromEntries(Object.entries(d.info ?? {}).filter(([, v]) => !pending(v)));
      }
    } else if (event.type === 'update' && event.success) {
      (out[event.domain] ??= {})[event.key] = event.data;
    } else if (event.type === 'finish') done(out);
    return out;
  };
}

// Everything it will say, as { facts (name -> text/number/yes-no), core
// (its own CPU and memory, or null), notes }.
export async function haSystem(conn, { timeoutMs = 8000, WebSocketImpl } = {}) {
  let sock;
  try {
    sock = await HaSocket.open(wsUrl(conn), conn.token, { timeoutMs, WebSocketImpl });
  } catch (err) {
    return { facts: {}, core: null, notes: [`WebSocket API: ${err.message}`] };
  }
  // refused (not an administrator) or not there (no Supervisor): just less to show
  const quiet = (p) => p.catch(() => null);
  const sup = (endpoint) => quiet(sock.call({ type: 'supervisor/api', endpoint, method: 'get' }));
  try {
    const [health, host] = await Promise.all([
      quiet(sock.subscribe({ type: 'system_health/info' }, healthCollector(), WAIT_MS)),
      sup('/host/info'),
    ]);
    const [os, core, supervisor, coreStats] = host ? await Promise.all([sup('/os/info'), sup('/core/info'), sup('/supervisor/info'), sup('/core/stats')]) : [];
    return { ...shape({ health, host, os, core, supervisor, coreStats }), notes: [] };
  } finally {
    sock.close();
  }
}

// The answers, put together (exported for the tests).
export function shape({ health, host, os, core, supervisor, coreStats }) {
  const ha = health?.homeassistant ?? {};
  const hassio = health?.hassio ?? {};
  const rec = health?.recorder ?? {};
  const update = (x) => (x == null ? null : x.update_available ? x.version_latest ?? 'yes' : 'no');
  const facts = {
    Version: core?.version ?? ha.version ?? null,
    'Installation type': ha.installation_type ?? null,
    'Operating system': host?.operating_system ?? (ha.os_name ? `${ha.os_name} ${ha.os_version ?? ''}`.trim() : null),
    Board: os?.board ?? hassio.board ?? null,
    Architecture: ha.arch ?? core?.arch ?? null,
    Hostname: host?.hostname ?? null,
    Kernel: host?.kernel ?? null,
    Virtualization: host?.virtualization || hassio.virtualization || null,
    'Python version': ha.python_version ?? null,
    'Time zone': ha.timezone ?? host?.timezone ?? null,
    Supervisor: supervisor?.version ?? hassio.supervisor_version ?? null,
    Healthy: yesNo(supervisor?.healthy ?? hassio.healthy),
    Supported: yesNo(supervisor?.supported ?? hassio.supported),
    'Core update': update(core),
    'OS update': update(os),
    'Supervisor update': update(supervisor),
    Database: rec.database_engine ? `${rec.database_engine} ${rec.database_version ?? ''}`.trim() : null,
    'Database size': rec.estimated_db_size ?? null,
    'Core CPU': round(coreStats?.cpu_percent),
    'Core memory': round(coreStats?.memory_percent),
  };
  for (const k of Object.keys(facts)) if (facts[k] == null || facts[k] === '') delete facts[k];
  return {
    facts,
    core: coreStats ? { cpu: round(coreStats.cpu_percent), memory: round(coreStats.memory_percent), usage: coreStats.memory_usage ?? null, limit: coreStats.memory_limit ?? null } : null,
  };
}
