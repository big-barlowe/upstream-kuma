// Certificate and domain expiry: which monitors the readings fit, the domain
// lookup (RDAP, whois, caching), the HTTPS check's certificate, and the
// problem definitions that watch them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';
import { Domains, candidates, whoisDate, FRESH_MS, RETRY_MS } from '../src/domain.js';
import { checkHttp } from '../src/checkers/http.js';
import { canRead, isDomainName } from '../public/js/readings.js';
import { evaluate } from '../src/problems.js';
import { KEY, CERT } from './fake-tls.js';

const DAY = 86400000;

test('which monitors a certificate or domain reading fits', () => {
  const web = (url) => ({ type: 'http', config: { url } });
  assert.equal(canRead('cert', web('https://shop.example.com/')), true);
  assert.equal(canRead('cert', web('http://shop.example.com/')), false, 'no certificate without https');
  assert.equal(canRead('domain', web('http://shop.example.com/')), true);
  assert.equal(canRead('domain', web('https://192.168.1.20:5000/')), false, 'an address has no registration');
  assert.equal(canRead('domain', web('https://[::1]/')), false);
  assert.equal(canRead('domain', web('http://nas.local/')), false);
  assert.equal(canRead('domain', web('http://router.home.arpa/')), false);
  assert.equal(canRead('domain', web('http://printer/')), false);
  assert.equal(canRead('cert', { type: 'snmp', config: { host: 'x' } }), false);
  assert.equal(canRead('cpu', web('https://x.com')), false, 'CPU definitions leave websites alone');
  // /api/state's monitors carry target and sourceServer instead of config
  assert.equal(canRead('cert', { type: 'http', target: 'https://example.com' }), true);
  assert.equal(canRead('cpu', { type: 'zabbix', sourceServer: 'zabbix' }), false);
  assert.equal(canRead('cpu', { type: 'zabbix', config: { hostId: '7' } }), true);
  assert.equal(isDomainName('example.co.uk'), true);
});

test('domain names to ask about and whois dates', () => {
  assert.deepEqual(candidates('Shop.Example.co.uk.'), ['co.uk', 'example.co.uk', 'shop.example.co.uk']);
  assert.deepEqual(candidates('example.com'), ['example.com']);
  const jan3 = Date.UTC(2027, 0, 3);
  for (const s of ['2027-01-03', '2027-01-03T00:00:00Z', '2027.01.03', '03.01.2027', '03/01/2027', '03-Jan-2027 UTC']) assert.equal(whoisDate(s), jan3, s);
  assert.equal(whoisDate('2027-01-03 12:30:00'), jan3 + 12.5 * 3600000);
  assert.equal(whoisDate('soon'), null);
});

// A registry over RDAP: `domains` maps names to { expires, registrar } or a status.
function rdap(domains, { bootstrap = { services: [[['com', 'uk'], ['https://rdap.test/v1']]] } } = {}) {
  const asked = [];
  const reply = (status, body) => ({ status, ok: status < 300, json: async () => body });
  const fetch = async (url) => {
    asked.push(url);
    if (url === 'https://data.iana.org/rdap/dns.json') return typeof bootstrap === 'number' ? reply(bootstrap) : reply(200, bootstrap);
    const name = decodeURIComponent(url.replace('https://rdap.test/v1/domain/', ''));
    const d = domains[name];
    if (d == null) return reply(404);
    if (typeof d === 'number') return reply(d);
    // a public suffix, as Nominet answers for co.uk
    if (d === 'suffix') return reply(200, { ldhName: name, events: [{ eventAction: 'last update of RDAP database', eventDate: '2026-12-04T00:00:00Z' }] });
    return reply(200, {
      ldhName: name,
      events: [{ eventAction: 'registration', eventDate: '2001-01-01T00:00:00Z' }, ...(d.expires ? [{ eventAction: 'expiration', eventDate: d.expires }] : [])],
      entities: d.registrar ? [{ roles: ['registrar'], vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', d.registrar]]] }] : [],
    });
  };
  return { fetch, asked };
}

test('RDAP: the registered domain only, shortest name first, asked once', async () => {
  let clock = Date.UTC(2026, 11, 1);
  const reg = rdap({ 'co.uk': 'suffix', 'example.co.uk': { expires: '2027-03-01T00:00:00Z', registrar: 'Registrar Ltd' } });
  const d = new Domains({ fetch: reg.fetch, whois: async () => assert.fail('no whois for RDAP TLDs'), now: () => clock });
  const want = { name: 'example.co.uk', at: clock, expires: Date.UTC(2027, 2, 1), registrar: 'Registrar Ltd', via: 'rdap' };
  const [a, b] = await Promise.all([d.lookup('shop.example.co.uk'), d.lookup('shop.example.co.uk')]);
  assert.deepEqual(a, want);
  assert.deepEqual(b, want);
  assert.deepEqual(reg.asked.map((u) => u.split('/').pop()), ['dns.json', 'co.uk', 'example.co.uk'], 'once, and never the subdomain');
  // another subdomain of it: nothing new to ask
  assert.deepEqual(await d.lookup('www.example.co.uk'), want);
  assert.equal(d.fresh('www.example.co.uk'), true);
  assert.equal(reg.asked.length, 3);
  // twice a day
  clock += FRESH_MS + 1;
  assert.equal(d.fresh('shop.example.co.uk'), false);
  await d.lookup('shop.example.co.uk');
  assert.deepEqual(reg.asked.slice(3).map((u) => u.split('/').pop()), ['co.uk', 'example.co.uk']);
  // nothing to ask about
  assert.equal(await d.lookup('192.168.1.1'), null);
  assert.equal(await d.lookup('nas.local'), null);
});

test('whois for TLDs without RDAP; errors are kept and retried within the hour', async () => {
  let clock = Date.UTC(2026, 11, 1);
  const whoisAsked = [];
  const whois = async (server, q) => {
    whoisAsked.push(`${server} ${q}`);
    if (server === 'whois.iana.org') return q === 'xx' ? '% IANA WHOIS server\nrefer:        whois.nic.xx\n' : '% no referral\n';
    if (q === 'example.xx') return 'Domain Name: example.xx\nRegistrar: Example Registrar\nExpiry Date: 05.06.2027\n';
    return '%% No match for that name\n';
  };
  const reg = rdap({ 'example.com': 503, 'quiet.com': { registrar: 'Silent' } });
  const d = new Domains({ fetch: reg.fetch, whois, now: () => clock });
  assert.deepEqual(await d.lookup('www.example.xx'), { name: 'example.xx', at: clock, expires: Date.UTC(2027, 5, 5), registrar: 'Example Registrar', via: 'whois' });
  assert.deepEqual(whoisAsked, ['whois.iana.org xx', 'whois.nic.xx example.xx']);
  assert.match((await d.lookup('www.nowhere.yy')).error, /\.yy has no RDAP or whois service/);

  // a registry that fails: said, and asked again after RETRY_MS (not FRESH_MS)
  const failed = await d.lookup('shop.example.com');
  assert.match(failed.error, /rdap\.test answered HTTP 503/);
  const n = reg.asked.length;
  clock += RETRY_MS / 2;
  await d.lookup('shop.example.com');
  assert.equal(reg.asked.length, n, 'not yet');
  clock += RETRY_MS;
  await d.lookup('shop.example.com');
  assert.equal(reg.asked.length, n + 1);
  // registered, but no expiry published
  assert.match((await d.lookup('quiet.com')).error, /The \.com registry doesn’t publish when its domains expire/);
  // not registered at any level
  assert.match((await d.lookup('www.unknown.com')).error, /No registration found for unknown\.com/);
  // IANA's list unreadable
  const down = new Domains({ fetch: rdap({}, { bootstrap: 500 }).fetch, whois, now: () => clock });
  assert.match((await down.lookup('example.com')).error, /IANA’s list of registries couldn’t be read/);
  // a snapshot from before a restart counts
  const again = new Domains({ fetch: async () => assert.fail('seeded'), whois, now: () => clock });
  again.seed({ name: 'example.xx', at: clock - 3600000, expires: 1, via: 'whois' });
  assert.equal((await again.lookup('www.example.xx')).expires, 1);
});

test('the HTTPS check reads the certificate, through redirects too', async (t) => {
  const tls = https.createServer({ key: KEY, cert: CERT }, (req, res) => res.end('ok'));
  await new Promise((r) => tls.listen(0, '127.0.0.1', r));
  const plain = http.createServer((req, res) => res.writeHead(301, { Location: `https://127.0.0.1:${tls.address().port}/` }).end());
  await new Promise((r) => plain.listen(0, '127.0.0.1', r));
  t.after(() => { tls.close(); plain.close(); tls.closeAllConnections(); plain.closeAllConnections(); });
  const mon = (url, extra = {}) => ({ type: 'http', timeout: 5, config: { url, ignoreTls: true, ...extra } });

  const r = await checkHttp(mon(`https://127.0.0.1:${tls.address().port}/`));
  assert.equal(r.ok, true);
  assert.equal(r.data.domain, null, 'an address: no domain');
  const c = r.data.tls;
  assert.equal(c.subject, 'shop.example.com');
  assert.equal(c.issuer, 'Test');
  assert.deepEqual(c.names, ['shop.example.com', 'www.example.com']);
  assert.equal(new Date(c.validTo).getUTCFullYear(), 2126);
  assert.ok(c.validFrom < Date.now());
  assert.equal(c.trusted, false);
  assert.equal(c.error, 'DEPTH_ZERO_SELF_SIGNED_CERT');
  assert.equal(c.host, '127.0.0.1');
  // again, on a resumed connection or session: still there
  assert.equal((await checkHttp(mon(`https://127.0.0.1:${tls.address().port}/`))).data.tls.subject, 'shop.example.com');
  // http:// redirecting to https://: the https hop's certificate
  assert.equal((await checkHttp(mon(`http://127.0.0.1:${plain.address().port}/`))).data.tls.subject, 'shop.example.com');
  // a failed check still says what it saw
  assert.equal((await checkHttp(mon(`https://127.0.0.1:${tls.address().port}/`, { keyword: 'nope' }))).data.tls.subject, 'shop.example.com');
  // without ignoring errors, a self-signed certificate fails the check
  await assert.rejects(checkHttp(mon(`https://127.0.0.1:${tls.address().port}/`, { ignoreTls: false })), /self-signed/);
});

test('a reading reads days left', () => {
  const now = Date.UTC(2026, 11, 4, 12);
  const cert = { config: { readings: [{ source: 'cert', op: '<', value: 14 }] } };
  const dom = { config: { readings: [{ source: 'domain', op: '<', value: 30 }] } };
  const shop = { id: 1, type: 'http', config: { url: 'https://shop.example.com' } };
  const data = { tls: { validTo: now + 10.5 * DAY }, domain: { name: 'example.com', expires: now - 1.5 * DAY } };
  assert.deepEqual(evaluate(cert, { data }, shop, now), { state: 'open', value: 'Certificate: 10 days left (2026-12-15)', reading: 0 });
  assert.deepEqual(evaluate(dom, { data }, shop, now), { state: 'open', value: 'example.com: expired 2 days ago (2026-12-03)', reading: 0 });
  assert.equal(evaluate(cert, { data: { tls: { validTo: now + 40 * DAY } } }, shop, now).state, 'ok');
  assert.equal(evaluate(dom, { data: { domain: { name: 'x.com', error: 'nope' } } }, shop, now).state, 'unknown');
  // http://: the cert reading doesn't fit, so it isn't read at all
  assert.equal(evaluate(cert, { data }, { ...shop, config: { url: 'http://shop.example.com' } }, now).state, 'unknown');
});

test('certificate and domain definitions watch only the monitors they fit', async () => {
  const store = new Store(':memory:');
  let clock = Date.UTC(2026, 11, 4, 12);
  const data = {};
  const sent = [];
  const engine = new Engine({
    store,
    now: () => clock,
    checkers: {
      http: (m) => ({ ok: true, ping: 1, msg: 'HTTP 200', data: data[m.name] }),
      snmp: () => ({ ok: true, ping: 1, msg: 'ok', probe: {}, data: { cpu: { load: 10 } } }),
    },
    notify: async (channels, alert) => {
      sent.push(alert);
      return channels.map((c) => ({ id: c.id, name: c.name, ok: true }));
    },
    schedule: () => null,
    cancel: () => {},
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const call = (method, p, body) => createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) })({ method }, new URL(`http://x${p}`), body);
  const ids = {};
  const add = (name, type, config) => {
    ids[name] = store.createMonitor({ name, type, config, interval: 60, retries: 0, retryInterval: 20, timeout: 5, resendInterval: 0, parentMode: 'all', active: true });
  };
  add('Shop', 'http', { url: 'https://shop.example.com/' });
  add('Blog', 'http', { url: 'http://blog.example.org/' });
  add('NAS', 'http', { url: 'https://192.168.1.5:5001/' });
  add('UPS', 'snmp', { host: 'ups' });
  const log = store.createNotification({ name: 'Log', type: 'webhook', config: {} });
  store.createRule({ channelIds: [log] });
  engine.reload();
  const checkAll = async () => {
    clock += 60_000;
    for (const id of Object.values(ids)) await engine.check(id);
    await engine.idle();
  };

  const cert = await call('POST', '/api/problems', { name: 'Certificate expiring', severity: 'warning', config: { readings: [{ source: 'cert', op: '<', value: 14 }] } });
  const dom = await call('POST', '/api/problems', { name: 'Domain expiring', severity: 'severe', config: { readings: [{ source: 'domain', op: '<', value: 30 }] } });
  const cpu = await call('POST', '/api/problems', { name: 'CPU busy', severity: 'warning', config: { readings: [{ source: 'cpu', op: '>=', value: 90 }] } });
  data.Shop = { tls: { validTo: clock + 10 * DAY }, domain: { name: 'example.com', expires: clock + 200 * DAY } };
  data.Blog = { tls: null, domain: { name: 'example.org', expires: clock + 20 * DAY } };
  data.NAS = { tls: { validTo: clock + 300 * DAY }, domain: null };
  await checkAll();

  const cov = Object.fromEntries((await call('GET', '/api/problems')).filter((p) => p.kind === 'value').map((p) => [p.name, p.coverage.monitors.map((x) => [x.monitorId, x.state]).sort((a, b) => a[0] - b[0])]));
  assert.deepEqual(cov['Certificate expiring'], [[ids.Shop, 'open'], [ids.NAS, 'ok']].sort((a, b) => a[0] - b[0]), 'https:// sites only');
  assert.deepEqual(cov['Domain expiring'], [[ids.Shop, 'ok'], [ids.Blog, 'open']], 'not the address');
  assert.deepEqual(cov['CPU busy'], [[ids.UPS, 'ok']], 'websites aren’t "can’t be read" for CPU');
  // NAS: watched for its certificate, not for a domain (an address)
  assert.equal((await call('GET', `/api/monitors/${ids.NAS}/problems`)).find((x) => x.problem.id === cert.id).state, 'ok');
  assert.equal((await call('GET', `/api/monitors/${ids.NAS}/problems`)).some((x) => x.problem.id === dom.id), false);

  assert.deepEqual(sent.map((a) => [a.kind, a.monitor.name, a.problem.name]).sort(), [['problem', 'Blog', 'Domain expiring'], ['problem', 'Shop', 'Certificate expiring']]);
  assert.match(sent.find((a) => a.monitor.name === 'Shop').message, /Certificate: 9 days left \(2026-12-14\)/);
  assert.equal(engine.openProblems().filter((x) => x.problemId === cpu.id).length, 0);

  // renewed: resolved
  sent.length = 0;
  data.Shop.tls.validTo = clock + 90 * DAY;
  await checkAll();
  assert.deepEqual(sent.map((a) => [a.kind, a.monitor.name]), [['resolved', 'Shop']]);
  // tagged definitions list monitors they don't fit apart, as before
  const tag = store.createTag({ name: 'Web', color: '#60a5fa' });
  store.setMonitorTags(ids.Blog, [tag]);
  store.setMonitorTags(ids.UPS, [tag]);
  await call('PUT', `/api/problems/${cert.id}`, { config: { ...cert.config, tagIds: [tag] } });
  const tagged = (await call('GET', '/api/problems')).find((p) => p.id === cert.id).coverage;
  assert.deepEqual(tagged.notSnmp.sort(), [ids.Blog, ids.UPS].sort());
});
