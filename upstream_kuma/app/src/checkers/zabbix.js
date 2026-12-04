// A host Zabbix monitors, as Zabbix sees it (src/zabbix.js does the API).
// When it's down is its server's rule (`down` in Settings → Sources,
// normalizeDown() in zabbix.js), the same for every host of that server.
// Without a host, the monitor is the Zabbix server itself: up while the API
// answers and takes the token.
import { zabbixHub, availability, standardValues, frontendUrl, normalizeDown, hasTag, hasName, SEVERITIES, SEVERITY_LABEL } from '../zabbix.js';

const MAX_PROBLEMS = 200;
const cut = (s, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export async function checkZabbix(monitor) {
  const c = monitor.config ?? {};
  const hub = zabbixHub();
  if (!c.hostId && !c.host) {
    const s = await hub.status(c.server);
    return { ok: true, ping: s.ping, msg: `Zabbix ${s.version} · ${s.hosts} host${s.hosts === 1 ? '' : 's'} monitored` };
  }
  const got = await hub.host(c.server, { hostId: c.hostId, host: c.host });
  if (!got) return { ok: false, msg: `Zabbix has no host ${c.host ? `“${c.host}”` : `with id ${c.hostId}`}` };
  const { host } = got;
  const problems = got.problems.slice(0, MAX_PROBLEMS);
  const std = standardValues(got.items);
  const server = hub.find(c.server);
  // `url`: the frontend, for links to the host there; `summary`: the
  // standard values, so the page needn't know item keys
  const rule = normalizeDown(server?.down);
  // `down`: the rule, so the page can say when it counts as down
  const data = { zabbix: { server: server?.name ?? '', url: server ? frontendUrl(server.url) : null, version: got.version }, host, problems, items: got.items, summary: std, down: rule };
  const ping = std.ping ?? undefined;
  if (!host.monitored) return { ok: false, msg: 'Disabled in Zabbix, so nothing checks it', data };

  const reach = availability(host);
  if (rule.interfaces && reach === 'down') {
    const err = host.interfaces.find((i) => i.main && i.available === 'down')?.error;
    return { ok: false, ping, msg: cut(`Zabbix can’t reach it${err ? `: ${err}` : ''}`), data };
  }
  const live = problems.filter((p) => !p.suppressed).sort((a, b) => b.severity - a.severity || b.since - a.since);
  const tagged = live.filter((p) => hasTag(p.tags, rule.tag) || hasName(p.name, rule.names));
  if (tagged.length) {
    return { ok: false, ping, msg: cut(`${tagged[0].name}${tagged.length > 1 ? ` (+${tagged.length - 1} more)` : ''}`), data };
  }
  const min = SEVERITIES.indexOf(rule.severity);
  const bad = rule.severity === 'none' || min < 0 ? [] : live.filter((p) => p.severity >= min);
  if (bad.length) {
    return { ok: false, ping, msg: cut(`${SEVERITY_LABEL[bad[0].severity]}: ${bad[0].name}${bad.length > 1 ? ` (+${bad.length - 1} more)` : ''}`), data };
  }
  const maint = host.maintenance ? 'In maintenance · ' : '';
  if (live.length) {
    return { ok: true, ping, msg: cut(`${maint}${live.length} problem${live.length === 1 ? '' : 's'}: ${live[0].name}`), data };
  }
  const parts = [];
  if (std.cpu != null) parts.push(`CPU ${Math.round(std.cpu)}%`);
  if (std.memory != null) parts.push(`Memory ${Math.round(std.memory)}%`);
  if (!parts.length && std.disks.length) parts.push(`${std.disks[0].name} ${Math.round(std.disks[0].value)}% full`);
  return { ok: true, ping, msg: `${maint}${parts.join(' · ') || (reach === 'up' ? 'Available' : 'No problems')}`, data };
}
