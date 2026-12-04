// A Home Assistant instance's machine, from its System Monitor integration
// (and its update entities), read over the REST API like any entity, so any
// token will do. Its sensors are found in /api/states at most every
// FIND_MS (2 minutes while one it needs is missing); each check then reads
// only those, one /api/states/<id> each.

export const PREFIX = 'sensor.system_monitor_';
// What the instance's Resources need, by the System Monitor sensor's key
// (entity id after the prefix, as Home Assistant names them by default).
// `also`: the same sensor under another name (Home Assistant versions differ:
// the boot time is "Last boot" in some, "Uptime" in others).
export const NEEDED = [
  { key: 'processor_use', name: 'Processor use', for: 'CPU' },
  { key: 'memory_usage', name: 'Memory usage', for: 'memory' },
  { key: 'disk_usage', name: 'Disk usage /', for: 'disk' },
  { key: 'uptime', name: 'Uptime', for: 'uptime', also: [{ key: 'last_boot', name: 'Last boot' }] },
];
const keysOf = (n) => [n.key, ...(n.also ?? []).map((x) => x.key)];
// the boot time: a timestamp (both names), or a duration in some unit
const DURATION = { s: 1, sec: 1, min: 60, h: 3600, d: 86400 };
function bootTime(x, now) {
  if (!x || x.dead || x.value == null) return NaN;
  if (typeof x.value === 'number') return DURATION[x.unit] ? now - x.value * DURATION[x.unit] * 1000 : NaN;
  return Date.parse(x.value);
}
const UPDATES = {
  'update.home_assistant_core_update': 'Core update',
  'update.home_assistant_operating_system_update': 'OS update',
  'update.home_assistant_supervisor_update': 'Supervisor update',
};
const FIND_MS = 10 * 60000;
const FIND_MISSING_MS = 2 * 60000;
const SM = /^System Monitor\s+/i;

const isSysmon = (s) => s.entity_id.startsWith(PREFIX) || (s.entity_id.startsWith('sensor.') && SM.test(s.attributes?.friendly_name ?? ''));
// "processor_use", "disk_usage_media" (by id), or from a renamed one's name
const keyOf = (s) => (s.entity_id.startsWith(PREFIX) ? s.entity_id.slice(PREFIX.length)
  : String(s.attributes?.friendly_name ?? '').replace(SM, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
const nameOf = (s) => String(s.attributes?.friendly_name ?? s.entity_id).replace(SM, '');
const number = (v) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const DEAD = new Set(['unavailable', 'unknown']);

// Entity ids worth reading, found per instance: { at, ids, missing }.
const found = new Map();

export function forgetFound() {
  found.clear();
}

// The System Monitor sensors and update entities of an instance, read now:
// [state objects]. get(path) is haRequest bound to the instance.
export async function readStates(connId, get, now = Date.now()) {
  let f = found.get(connId);
  if (!f || now - f.at > (f.missing ? FIND_MISSING_MS : FIND_MS)) {
    const all = await get('/api/states');
    const states = (all ?? []).filter((s) => isSysmon(s) || UPDATES[s.entity_id]);
    const keys = new Set(states.filter(isSysmon).map(keyOf));
    found.set(connId, { at: now, ids: states.map((s) => s.entity_id), missing: NEEDED.some((n) => !keysOf(n).some((k) => keys.has(k))) });
    return states;
  }
  const got = await Promise.all(f.ids.map((id) => get(`/api/states/${encodeURIComponent(id)}`).catch((err) => {
    if (/HTTP 404/.test(err.message)) f.at = 0; // gone (renamed, disabled): look again next time
    return null;
  })));
  return got.filter(Boolean);
}

// What the states say: { sensors: [{ id, key, name, value, unit }],
// summary: { cpu, memory, disks: [{ name (mount), value }], uptime }, boot,
// facts (update entities), notes ("Enable … in the System Monitor
// integration").
export function fromStates(states, now = Date.now()) {
  const sensors = [];
  const facts = {};
  for (const s of states) {
    if (UPDATES[s.entity_id]) {
      if (!DEAD.has(s.state)) facts[UPDATES[s.entity_id]] = s.state === 'on' ? s.attributes?.latest_version ?? 'yes' : 'no';
      continue;
    }
    if (!isSysmon(s)) continue;
    const dead = DEAD.has(s.state);
    sensors.push({ id: s.entity_id, key: keyOf(s), name: nameOf(s), value: dead ? null : number(s.state) ?? s.state, unit: s.attributes?.unit_of_measurement ?? null, dead });
  }
  sensors.sort((a, b) => a.name.localeCompare(b.name));
  const byKey = new Map(sensors.map((x) => [x.key, x]));
  const val = (key) => (byKey.get(key)?.dead ? null : number(byKey.get(key)?.value));
  // every mount's usage: "Disk usage /" -> "/", "Disk usage /media" -> "/media"
  const disks = sensors.filter((x) => /^disk_usage(_|$)/.test(x.key) && number(x.value) != null)
    .map((x) => ({ name: x.name.replace(/^Disk usage\s*/i, '') || '/', value: Math.round(Number(x.value) * 10) / 10 }));
  const bootAt = [byKey.get('uptime'), byKey.get('last_boot')].map((x) => bootTime(x, now)).find(Number.isFinite) ?? NaN;
  const any = sensors.length > 0;
  const notes = [];
  if (!any) {
    notes.push(`Add the System Monitor integration (Settings → Devices & services) and enable its ${NEEDED.map((n) => n.name).join(', ')} sensors, for this machine’s CPU, memory, disk and uptime`);
  } else {
    for (const n of NEEDED) {
      const x = keysOf(n).map((k) => byKey.get(k)).find(Boolean);
      const names = [n, ...(n.also ?? [])].map((y) => `${y.name} (${PREFIX}${y.key})`).join(' or ');
      if (!x) notes.push(`Enable ${names} in the System Monitor integration, for its ${n.for}`);
      else if (x.dead) notes.push(`${x.name} (${x.id}) is ${x.value ?? 'unavailable'} in Home Assistant`);
    }
  }
  return {
    sensors,
    summary: {
      cpu: val('processor_use'),
      memory: val('memory_usage'),
      disks,
      uptime: Number.isFinite(bootAt) ? Math.max(0, Math.round((now - bootAt) / 1000)) : null,
    },
    boot: Number.isFinite(bootAt) ? bootAt : null,
    facts,
    notes,
  };
}
