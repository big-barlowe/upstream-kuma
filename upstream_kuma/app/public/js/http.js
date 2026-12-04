// An HTTP(S) monitor's certificate and domain registration (the check's
// `data`: { tls, domain }, from src/checkers/http.js and src/domain.js): two
// lines in Flows' details panel and a card on the monitor page.
import { h, fmtAgo, fmtTime } from './util.js';
import { hostOf, isDomainName, urlOf } from './readings.js';

const DAY = 86400000;

// Whole days until `at` (negative once past).
const daysLeft = (at) => Math.floor((at - Date.now()) / DAY);
const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

// "41 days left", "expires today", "expired 3 days ago", coloured as it nears.
function left(at) {
  const d = daysLeft(at);
  const text = d > 1 ? `${d} days left` : d === 1 ? '1 day left' : d === 0 ? 'expires today' : `expired ${-d} day${d === -1 ? '' : 's'} ago`;
  return h('span', { class: d < 7 ? 'sev-text-severe' : d < 30 ? 'sev-text-warning' : '' }, text);
}

// What there is to say about each, or why there's nothing.
function certState(m, d) {
  if (!/^https:/i.test(urlOf(m))) return d?.tls ? 'ok' : 'http';
  return d?.tls ? 'ok' : 'none';
}
function domainState(m, d) {
  if (!isDomainName(hostOf(urlOf(m)))) return 'private';
  if (!d?.domain) return 'none';
  return d.domain.error ? 'error' : 'ok';
}

// Two lines for the details panel.
export function httpSummary(m, snap) {
  const d = snap?.data;
  const cs = certState(m, d);
  const ds = domainState(m, d);
  if (cs === 'http' && ds === 'private') return null;
  const item = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));
  return h('div', { class: 'snmp-summary' },
    h('dl', { class: 'snmp-facts' },
      cs === 'ok' ? item('Certificate', [left(d.tls.validTo), h('span', { class: 'muted' }, ` · ${fmtDay(d.tls.validTo)}`)])
        : cs === 'none' ? item('Certificate', h('span', { class: 'muted' }, snap ? 'Read with the next check that gets an answer' : 'Loading…')) : null,
      ds === 'ok' ? item('Domain', [left(d.domain.expires), h('span', { class: 'muted' }, ` · ${d.domain.name}`)])
        : ds === 'error' ? item('Domain', h('span', { class: 'muted' }, d.domain.error))
          : ds === 'none' ? item('Domain', h('span', { class: 'muted' }, snap ? 'Not looked up yet' : 'Loading…')) : null));
}

// The monitor page's card.
export function httpSections(m, snap) {
  const d = snap?.data;
  const cs = certState(m, d);
  const ds = domainState(m, d);
  const fact = (label, value, wide = false) => (value == null || value === '' ? null
    : h('div', { class: `snmp-fact${wide ? ' wide' : ''}` }, h('dt', null, label), h('dd', null, value)));
  const t = d?.tls;
  const names = t?.names ?? [];
  const cert = cs === 'ok'
    ? h('dl', { class: 'snmp-grid' },
      fact('Expires', [fmtDay(t.validTo), ' · ', left(t.validTo)]),
      fact('Issued by', t.issuer),
      fact('For', t.subject),
      fact('Valid from', fmtDay(t.validFrom)),
      t.trusted === false ? fact('Trusted', h('span', { class: 'sev-text-warning' }, `No${t.error ? `: ${t.error}` : ''} (certificate errors are ignored for this monitor)`), true) : null,
      names.length > 1 || (names.length === 1 && names[0] !== t.subject)
        ? fact('Also covers', h('span', { class: 'zbx-chips' }, names.slice(0, 12).map((n) => h('span', { class: 'chip box mono' }, n)), names.length > 12 ? h('span', { class: 'muted small' }, ` +${names.length - 12} more`) : null), true) : null,
      t.host && t.host !== hostOf(urlOf(m)) ? fact('Read from', h('span', { class: 'mono' }, t.host), true) : null)
    : h('p', { class: 'muted small' }, cs === 'http'
      ? 'Not HTTPS, so there is no certificate to read.'
      : snap ? 'Not read yet: it is read with every check that gets an answer.' : 'Loading…');
  const dm = d?.domain;
  const domain = ds === 'ok'
    ? h('dl', { class: 'snmp-grid' },
      fact('Domain', h('span', { class: 'mono' }, dm.name)),
      fact('Expires', [fmtDay(dm.expires), ' · ', left(dm.expires)]),
      fact('Registrar', dm.registrar),
      fact('Looked up', h('span', { title: fmtTime(dm.at) }, `${fmtAgo(dm.at)} · ${dm.via === 'whois' ? 'whois' : 'RDAP'}`)))
    : h('p', { class: 'muted small' }, ds === 'private'
      ? `${hostOf(urlOf(m)) || 'This address'} isn’t a registered domain name, so there is no registration to look up.`
      : ds === 'error' ? [`${dm.name ? `${dm.name}: ` : ''}${dm.error}.`, dm.at ? h('span', { title: fmtTime(dm.at) }, ` Looked up ${fmtAgo(dm.at)}.`) : null]
        : snap ? 'Not looked up yet: it is, with the next check.' : 'Loading…');
  return h('section', { class: 'card http-expiry' },
    h('div', { class: 'card-head' }, h('h2', null, 'Certificate & domain'),
      snap?.at ? h('span', { class: 'muted small' }, `read ${fmtAgo(snap.at)}`) : null),
    h('div', { class: 'http-expiry-grid' },
      h('div', null, h('h4', null, 'TLS certificate'), cert),
      h('div', null, h('h4', null, 'Domain registration'), domain)),
    h('p', { class: 'muted small admin-only' }, 'A problem definition can watch either (Settings → Problem definitions → Certificate expiring or Domain expiring). The domain is looked up with its registry twice a day.'));
}
