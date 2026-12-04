import http from 'node:http';
import https from 'node:https';
import { domains } from '../domain.js';
import { lookup } from '../resolve.js';
import { hostOf, isDomainName } from '../../public/js/readings.js';

const MAX_BODY = 1024 * 1024;
const MAX_REDIRECTS = 5;

// "200-299,301,404" -> predicate
export function parseStatusCodes(spec) {
  const ranges = String(spec || '200-299')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const [lo, hi] = part.split('-').map((n) => Number(n.trim()));
      return [lo, Number.isFinite(hi) ? hi : lo];
    });
  return (code) => ranges.some(([lo, hi]) => code >= lo && code <= hi);
}

// Node's connection errors can come without a message: a host with several
// addresses (IPv4 and IPv6) that all refuse throws an AggregateError whose
// own message is empty. Name the failure and the host instead.
const NET_ERRORS = {
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  ETIMEDOUT: 'Connection timed out',
  EHOSTUNREACH: 'Host unreachable',
  ENETUNREACH: 'Network unreachable',
  ENOTFOUND: 'No such host',
  EAI_AGAIN: 'Name lookup failed',
};
export function netError(err, host) {
  if (err?.message) return err;
  const code = err?.code ?? err?.errors?.[0]?.code;
  return Object.assign(new Error(`${NET_ERRORS[code] ?? code ?? 'Connection failed'} (${host})`), { code });
}

// The certificate a TLS socket was shown, as a check keeps it.
const one = (v) => (Array.isArray(v) ? v[0] : v) || null;
export function certInfo(socket, host) {
  const c = socket?.getPeerCertificate?.();
  if (!c?.valid_to) return null;
  const names = String(c.subjectaltname ?? '').split(/,\s*/).filter((x) => x.startsWith('DNS:')).map((x) => x.slice(4));
  return {
    host,
    subject: one(c.subject?.CN) ?? names[0] ?? null,
    issuer: one(c.issuer?.O) ?? one(c.issuer?.CN),
    validFrom: Date.parse(c.valid_from),
    validTo: Date.parse(c.valid_to),
    names: names.slice(0, 50),
    serial: c.serialNumber ?? null,
    fingerprint: c.fingerprint256 ?? null,
    trusted: socket.authorized !== false,
    error: socket.authorized === false ? String(socket.authorizationError ?? '') || undefined : undefined,
  };
}

// No TLS session reuse: a resumed session doesn't send the certificate
// again, so the check couldn't read it (connections are still kept alive).
const httpsAgent = new https.Agent({ keepAlive: true, maxCachedSessions: 0 });

// Resolves { code, headers, url (after redirects), body: Buffer, size, cert }.
// The body is truncated to `opts.maxBody`; `size` is the full length; `cert`
// is the first HTTPS hop's certificate (certInfo()).
export function request(url, opts, redirectsLeft = MAX_REDIRECTS, cert = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: opts.method,
      headers: { 'User-Agent': 'UpstreamKuma/1.0', Accept: '*/*', ...opts.headers },
      rejectUnauthorized: !opts.ignoreTls,
      timeout: opts.timeoutMs,
      lookup,
      ...(u.protocol === 'https:' ? { agent: httpsAgent } : {}),
    }, (res) => {
      const code = res.statusCode;
      if (!cert && u.protocol === 'https:') cert = certInfo(res.socket, u.hostname);
      if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        resolve(request(new URL(res.headers.location, u).toString(), opts, redirectsLeft - 1, cert));
        return;
      }
      const max = opts.maxBody ?? MAX_BODY;
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        if (size < max) chunks.push(c);
        size += c.length;
      });
      res.on('end', () => resolve({ code, headers: res.headers, url, body: Buffer.concat(chunks).subarray(0, max), size, cert }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${opts.timeoutMs / 1000}s`)));
    req.on('error', (err) => reject(netError(err, u.host)));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// How long a check waits for a domain lookup; a slower one finishes in the
// background and the next check has it.
export const DOMAIN_WAIT_MS = 4000;

// `data` for the page and problem definitions: the certificate (tls) and the
// domain's registration (domain), each null when there's none to read.
async function expiryData(c, res, previous) {
  const host = hostOf(c.url);
  let domain = null;
  if (isDomainName(host)) {
    const d = domains();
    if (previous?.domain) d.seed(previous.domain); // after a restart
    domain = d.fresh(host) ? d.cached(host) : await Promise.race([d.lookup(host), new Promise((r) => setTimeout(r, DOMAIN_WAIT_MS).unref?.())]) ?? d.cached(host);
  }
  return { tls: res.cert ?? null, domain };
}

export async function checkHttp(monitor, { previous } = {}) {
  const c = monitor.config;
  if (!c.url) throw new Error('No URL configured');
  let headers = {};
  if (c.headers) {
    try {
      headers = typeof c.headers === 'string' ? JSON.parse(c.headers) : c.headers;
    } catch {
      throw new Error('Headers must be valid JSON');
    }
  }
  const start = performance.now();
  const res = await request(c.url, {
    method: c.method || 'GET',
    headers,
    body: c.body || null,
    ignoreTls: Boolean(c.ignoreTls),
    timeoutMs: monitor.timeout * 1000,
  }, MAX_REDIRECTS);
  const ping = Math.round(performance.now() - start);
  const body = res.body.toString('utf8');
  const data = { http: { code: res.code, size: res.size }, ...(await expiryData(c, res, previous)) };

  if (!parseStatusCodes(c.acceptedCodes)(res.code)) {
    return { ok: false, ping, msg: `HTTP ${res.code}`, data };
  }
  if (c.keyword) {
    const found = body.includes(c.keyword);
    if (found === Boolean(c.invertKeyword)) {
      return {
        ok: false,
        ping,
        msg: c.invertKeyword ? `Keyword "${c.keyword}" is present` : `Keyword "${c.keyword}" not found`,
        data,
      };
    }
  }
  return { ok: true, ping, msg: `HTTP ${res.code}`, data };
}
