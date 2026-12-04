import { config, isAddon } from '../config.js';
import { randomBytes } from 'node:crypto';
import { netError } from './http.js';
import { haSystem } from '../haws.js';
import { readStates, fromStates } from '../hasensors.js';

// Home Assistant instances (Settings → Sources). Under the add-on, the one it
// runs in, through the Supervisor (id `supervisor`); standalone, HA_URL and
// HA_TOKEN make one (id `env`). Both are always there and can't be edited.
// The rest are settings key `homeassistant` = { servers: [{ id, name, url,
// token }] }, handed over by createApi() with setHaServers().
let saved = [];
export function setHaServers(value) {
  // (a single { url, token } was how 0.27.0's previews saved one)
  const list = value?.servers ?? (value?.url ? [{ id: 'h0', name: 'Home Assistant', ...value }] : []);
  saved = list.filter((s) => s?.id && s.url && s.token);
}

export const newHaId = () => `h${randomBytes(4).toString('hex')}`;

// "https://ha.example.com:8123/", or with /api on the end: the base we add /api/... to.
export function haBase(url) {
  const text = String(url ?? '').trim();
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error('Give Home Assistant’s address, e.g. http://homeassistant.local:8123');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('The address must start with http:// or https://');
  return text.replace(/\/+$/, '').replace(/\/api$/i, '');
}

// Every instance, the built-in one first: { id, name, url, token, via }.
export function haServers() {
  const out = [];
  if (isAddon) out.push({ id: 'supervisor', name: 'Home Assistant', url: config.haUrl, token: config.haToken, via: 'addon' });
  else if (config.haUrl && config.haToken) out.push({ id: 'env', name: 'Home Assistant', url: haBase(config.haUrl), token: config.haToken, via: 'env' });
  for (const s of saved) out.push({ ...s, url: haBase(s.url), via: 'settings' });
  return out;
}

// A monitor's or channel's `server`: an id, a name, or blank for the first.
export function haFind(ref) {
  const list = haServers();
  if (!list.length) throw new Error('Home Assistant isn’t connected (Settings → Sources)');
  if (ref == null || ref === '') return list[0];
  const r = String(ref);
  const hit = list.find((s) => s.id === r) ?? list.find((s) => s.name.toLowerCase() === r.toLowerCase());
  if (!hit) throw new Error(`There’s no Home Assistant called “${r}” (Settings → Sources)`);
  return hit;
}
// the same, or null
export const haLookup = (ref) => {
  try {
    return haFind(ref);
  } catch {
    return null;
  }
};

export async function haRequest(path, { method = 'GET', body, timeoutMs = 10000, server, conn = haFind(server) } = {}) {
  let res;
  try {
    res = await fetch(`${conn.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error(`Home Assistant API: timed out after ${timeoutMs / 1000}s`);
    throw new Error(`Home Assistant API: ${netError(err.cause ?? err, new URL(conn.url).host).message}`);
  }
  if (res.status === 401) throw new Error('Home Assistant API: the token was refused (make a long-lived access token on your Home Assistant profile page)');
  if (!res.ok) throw new Error(`Home Assistant API: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

// What Settings → Sources shows when connecting: { version, name }.
export async function haTest(conn, { timeoutMs } = {}) {
  const c = await haRequest('/api/config', { conn, timeoutMs });
  if (!c?.version) throw new Error('Home Assistant API: that address answered, but not as Home Assistant');
  return { version: c.version, name: c.location_name ?? '' };
}

const DEAD_STATES = new Set(['unavailable', 'unknown']);

// The instance's own monitor's data: the System Monitor integration's sensors
// for the machine (CPU, memory, disks, uptime and the rest, hasensors.js;
// any token), update entities, and what Home Assistant says about itself
// (haws.js; some of it only to an administrator). { homeassistant: { facts,
// boot }, sensors, summary: { cpu, memory, disks, uptime }, core, notes }.
async function hostData(conn, config, timeoutMs) {
  const [states, ws] = await Promise.all([
    readStates(conn.id, (path) => haRequest(path, { conn, timeoutMs })).catch((err) => err),
    haSystem(conn, { timeoutMs }),
  ]);
  const sm = states instanceof Error ? fromStates([]) : fromStates(states);
  const notes = states instanceof Error ? [`System Monitor sensors: ${states.message}`] : sm.notes;
  const facts = { Version: config.version, ...ws.facts, ...sm.facts };
  return {
    homeassistant: { facts, boot: sm.boot },
    sensors: sm.sensors,
    summary: sm.summary,
    core: ws.core,
    notes: [...notes, ...ws.notes],
  };
}

// What an entity's check keeps (for problem definitions and the page): its
// state and its plain attributes (numbers, text, true/false), at most 60.
const MAX_ATTRS = 60;
export function entityData(state) {
  const attributes = {};
  for (const [k, v] of Object.entries(state.attributes ?? {})) {
    if (Object.keys(attributes).length >= MAX_ATTRS) break;
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 200)) attributes[k] = v;
  }
  return { state: String(state.state), unit: state.attributes?.unit_of_measurement ?? null, attributes };
}

// A Home Assistant monitor: an entity's state, or with no entity the instance
// itself (up while its API answers; its data is the machine it runs on,
// hostData()).
export async function checkHaEntity(monitor) {
  const { entityId, expectedState, server } = monitor.config;
  const conn = haFind(server);
  const timeoutMs = monitor.timeout * 1000;
  const start = performance.now();
  if (!entityId) {
    const c = await haTest(conn, { timeoutMs });
    const ping = Math.round(performance.now() - start);
    const data = await hostData(conn, c, Math.min(timeoutMs, 8000));
    const s = data.summary;
    const load = [s.cpu != null ? `CPU ${Math.round(s.cpu)}%` : null, s.memory != null ? `Memory ${Math.round(s.memory)}%` : null].filter(Boolean);
    return { ok: true, ping, msg: [`Home Assistant ${c.version}`, c.name || null, ...load].filter(Boolean).join(' · '), data };
  }
  let state;
  try {
    state = await haRequest(`/api/states/${encodeURIComponent(entityId)}`, { conn, timeoutMs });
  } catch (err) {
    if (/HTTP 404/.test(err.message)) return { ok: false, msg: `${entityId} does not exist` };
    throw err;
  }
  const ping = Math.round(performance.now() - start);
  const value = String(state.state);
  const data = entityData(state);
  if (expectedState) {
    const wanted = expectedState.split(',').map((s) => s.trim().toLowerCase());
    const ok = wanted.includes(value.toLowerCase());
    return { ok, ping, msg: ok ? `State: ${value}` : `State is "${value}", expected ${expectedState}`, data };
  }
  const ok = !DEAD_STATES.has(value);
  return { ok, ping, msg: `State: ${value}`, data };
}
