// What a monitor's Resources card shows, as % used per label: the values
// kept in resource_history for its charts. Labels are the card's own
// ('CPU', 'Memory', a storage or disk name), so the page asks by them.

// The resources in a check's data (SNMP or Zabbix), or null for none.
export function resourceValues(type, data) {
  if (!data) return null;
  const out = {};
  const put = (label, v) => {
    if (label && typeof v === 'number' && Number.isFinite(v) && !(label in out)) out[label] = Math.round(v * 10) / 10;
  };
  if (type === 'snmp') {
    if (data.cpu) put('CPU', data.cpu.load);
    for (const s of data.storage ?? []) if (s.size > 0) put(s.name, (s.used / s.size) * 100);
  } else if (type === 'ha_entity') {
    // a Home Assistant instance: the machine, and Core's own share
    const s = data.summary ?? {};
    put('CPU', s.cpu);
    put('Memory', s.memory);
    for (const d of s.disks ?? []) put(d.name, d.value);
    put('Core CPU', data.core?.cpu);
    put('Core memory', data.core?.memory);
  } else if (type === 'zabbix') {
    const s = data.summary ?? {};
    put('CPU', s.cpu);
    put('Memory', s.memory);
    for (const d of s.disks ?? []) put(d.name, d.value);
  }
  return Object.keys(out).length ? out : null;
}

// At most one sample per monitor this often.
export const RESOURCE_EVERY = 60000;
