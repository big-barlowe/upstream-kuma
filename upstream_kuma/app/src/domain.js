// When a domain's registration expires, for HTTP monitors: RDAP (the
// registries' JSON service, found through IANA's bootstrap file), else
// whois for TLDs without RDAP. Only the registered domain is asked about,
// shortest name first ("example.co.uk" before "shop.example.co.uk"), so
// subdomains never leave; each name is asked at most every FRESH_MS (any
// number of monitors share it), failures again after RETRY_MS.
import net from 'node:net';
import { log } from './config.js';
import { isDomainName } from '../public/js/readings.js';

const BOOTSTRAP = 'https://data.iana.org/rdap/dns.json';
export const FRESH_MS = 12 * 3600000;
export const RETRY_MS = 3600000;
const BOOTSTRAP_MS = 24 * 3600000;
const TIMEOUT_MS = 10000;
const MAX_WHOIS = 64 * 1024;

// The names to try for a host, shortest first, never the bare TLD.
export function candidates(host) {
  const labels = String(host ?? '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  const out = [];
  for (let n = 2; n <= labels.length; n++) out.push(labels.slice(-n).join('.'));
  return out;
}

// whois's expiry line, in the shapes registries use.
const EXPIRY = /^\s*(?:registry expiry date|registrar registration expiration date|expiration date|expiry date|expiration time|expires on|expires|expire date|paid-till|valid until|renewal date|domain expiration date|record expires on)\s*[:.]*\s*(.+?)\s*$/im;
const NOT_FOUND = /no match|not found|no data found|no entries found|no object found|status:\s*(free|available)|is available for/i;

// A whois date: ISO, "2027-01-03 12:00:00", "03-Jan-2027", "2027.01.03", "03.01.2027", "03/01/2027".
export function whoisDate(text) {
  const s = String(text).trim().replace(/\s*\(.*\)$/, '');
  let m = s.match(/^(\d{4})[./](\d{1,2})[./](\d{1,2})/);
  if (m) return Date.UTC(+m[1], m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (m) return Date.UTC(+m[3], m[2] - 1, +m[1]);
  const t = Date.parse(s.replace(/^(\d{4}-\d\d-\d\d) (\d)/, '$1T$2'));
  return Number.isFinite(t) ? t : null;
}

export function whoisQuery(server, query, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(43, server);
    let text = '';
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error(`whois ${server} timed out`)));
    sock.on('connect', () => sock.write(`${query}\r\n`));
    sock.on('data', (c) => {
      text += c.toString('utf8');
      if (text.length > MAX_WHOIS) sock.destroy();
    });
    sock.on('close', () => resolve(text.slice(0, MAX_WHOIS)));
    sock.on('error', (err) => reject(new Error(`whois ${server}: ${err.message || err.code}`)));
  });
}

async function getJson(fetchFn, url, timeoutMs) {
  const res = await fetchFn(url, { headers: { Accept: 'application/rdap+json, application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  return res.json();
}

const vcardName = (e) => (e?.vcardArray?.[1] ?? []).find((x) => x[0] === 'fn')?.[3] || null;

export class Domains {
  constructor({ fetch: fetchFn = globalThis.fetch, whois = whoisQuery, now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
    Object.assign(this, { fetchFn, whois, now, timeoutMs });
    this.names = new Map(); // name -> { at, found: false } | { at, value } | { at, error }
    this.pending = new Map(); // host -> promise
    this.bootstrap = null; // { at, services: Map(tld -> base url) }
  }

  // What's known about a host without asking anyone: { name, expires,
  // registrar, via, at } or { error, at }, or null.
  cached(host) {
    for (const name of candidates(host)) {
      const e = this.names.get(name);
      if (!e) return null;
      if (e.found === false) continue;
      return e.value ?? { name, error: e.error, at: e.at };
    }
    return null;
  }

  // Whether `cached(host)` is still good.
  fresh(host) {
    const c = this.cached(host);
    return Boolean(c) && this.now() - c.at < (c.error ? RETRY_MS : FRESH_MS);
  }

  // A result kept elsewhere (a monitor's last snapshot), after a restart.
  seed(value) {
    if (!value?.name || !value.at || this.names.has(value.name)) return;
    this.names.set(value.name, value.error ? { at: value.at, error: value.error } : { at: value.at, value });
  }

  // Look the host's domain up (once at a time per host); resolves what
  // cached() then says.
  lookup(host) {
    if (!isDomainName(host)) return Promise.resolve(null);
    if (this.fresh(host)) return Promise.resolve(this.cached(host));
    if (!this.pending.has(host)) {
      const p = this.#lookup(host).catch((err) => log.warn(`Domain lookup for ${host} failed:`, err.message)).finally(() => this.pending.delete(host));
      this.pending.set(host, p);
    }
    return this.pending.get(host).then(() => this.cached(host));
  }

  async #lookup(host) {
    const tld = host.split('.').pop();
    const base = await this.#rdapBase(tld).catch(() => undefined);
    for (const name of candidates(host)) {
      const had = this.names.get(name);
      const age = had ? this.now() - had.at : Infinity;
      if (had && had.found === false && age < FRESH_MS) continue;
      if (had && age < (had.error ? RETRY_MS : FRESH_MS)) return;
      let got;
      try {
        if (base === undefined) throw new Error('IANA’s list of registries couldn’t be read');
        got = base ? await this.#rdap(base, name) : await this.#whois(tld, name);
      } catch (err) {
        this.names.set(name, { at: this.now(), error: err.message });
        return;
      }
      if (!got) {
        this.names.set(name, { at: this.now(), found: false });
        continue;
      }
      const value = { name, at: this.now(), ...got };
      if (value.expires == null) {
        this.names.set(name, { at: value.at, error: `The .${tld} registry doesn’t publish when its domains expire` });
        return;
      }
      this.names.set(name, { at: value.at, value });
      return;
    }
    // nothing registered at any level: say so on the shortest name
    const [first] = candidates(host);
    if (first) this.names.set(first, { at: this.now(), error: `No registration found for ${first}` });
  }

  // The RDAP base URL for a TLD, null if it has none (whois then), undefined
  // if the bootstrap file can't be read.
  async #rdapBase(tld) {
    if (!this.bootstrap || this.now() - this.bootstrap.at > BOOTSTRAP_MS) {
      const json = await getJson(this.fetchFn, BOOTSTRAP, this.timeoutMs);
      const services = new Map();
      for (const [tlds, urls] of json?.services ?? []) {
        const url = urls.find((u) => u.startsWith('https:')) ?? urls[0];
        for (const t of tlds) services.set(t.toLowerCase(), url.endsWith('/') ? url : `${url}/`);
      }
      this.bootstrap = { at: this.now(), services };
    }
    return this.bootstrap.services.get(tld) ?? null;
  }

  // { expires, registrar, via } or null (not registered).
  async #rdap(base, name) {
    const json = await getJson(this.fetchFn, `${base}domain/${encodeURIComponent(name)}`, this.timeoutMs);
    if (!json) return null;
    const ev = (json.events ?? []).find((e) => e.eventAction === 'expiration');
    // a public suffix (co.uk) is an object of its own, never registered
    if (!ev && !(json.events ?? []).some((e) => e.eventAction === 'registration')) return null;
    const expires = ev ? Date.parse(ev.eventDate) : NaN;
    const registrar = vcardName((json.entities ?? []).find((e) => e.roles?.includes('registrar')));
    return { expires: Number.isFinite(expires) ? expires : null, registrar, via: 'rdap' };
  }

  async #whois(tld, name) {
    if (!this.whoisServers) this.whoisServers = new Map();
    if (!this.whoisServers.has(tld)) {
      const iana = await this.whois('whois.iana.org', tld, { timeoutMs: this.timeoutMs });
      this.whoisServers.set(tld, iana.match(/^\s*(?:whois|refer):\s*(\S+)/im)?.[1] ?? null);
    }
    const server = this.whoisServers.get(tld);
    if (!server) throw new Error(`.${tld} has no RDAP or whois service to ask`);
    const text = await this.whois(server, name, { timeoutMs: this.timeoutMs });
    const line = text.match(EXPIRY);
    if (line) return { expires: whoisDate(line[1]), registrar: text.match(/^\s*registrar(?: name)?\s*:\s*(.+?)\s*$/im)?.[1] ?? null, via: 'whois' };
    if (NOT_FOUND.test(text)) return null;
    return { expires: null, registrar: null, via: 'whois' };
  }
}

// The one the HTTP checker uses (tests swap it).
let current = new Domains();
export const domains = () => current;
export const setDomains = (d) => {
  current = d;
};
