// Name lookups for checks. The system resolver (getaddrinfo, musl on the
// add-on's Alpine image) asks for A and AAAA together and fails the whole
// lookup if either answer is an error: a DNS server or filter that answers
// "no such domain" (or SERVFAIL) for a missing AAAA record makes a site with a
// perfectly good IPv4 address ENOTFOUND (or EAI_AGAIN), for as long as that
// answer stays cached. Browsers (and glibc) take whichever family answers.
// So when the system lookup fails, ask for each family separately (c-ares,
// same servers) and use what comes back; the original error stands only if
// neither family has an address.
import dns from 'node:dns';
import net from 'node:net';
import { log } from './config.js';

const RETRY = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'ENODATA']);
const LOG_EVERY_MS = 60 * 60000;
const logged = new Map(); // host -> when it was last logged

let resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
// tests point the fallback at a fake DNS server
export function setFallbackServers(servers) {
  resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
  if (servers) resolver.setServers(servers);
}

// [{ address, family }] from separate A and AAAA queries (IPv4 first).
export async function resolveEach(hostname, family = 0) {
  const ask = (fam) => (family && family !== fam ? [] : (fam === 4 ? resolver.resolve4(hostname) : resolver.resolve6(hostname))
    .then((xs) => xs.map((address) => ({ address, family: fam })), () => []));
  const [v4, v6] = await Promise.all([ask(4), ask(6)]);
  return [...v4, ...v6];
}

// dns.lookup's signature, for the `lookup` option of net, tls, http(s) and dgram.
export function lookup(hostname, options, callback) {
  if (typeof options === 'function') [callback, options] = [options, {}];
  if (typeof options === 'number') options = { family: options };
  options ??= {};
  dns.lookup(hostname, options, (err, address, family) => {
    if (!err || !RETRY.has(err.code) || net.isIP(hostname)) return callback(err, address, family);
    const fam = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : Number(options.family) || 0;
    resolveEach(hostname, fam).then((list) => {
      if (!list.length) return callback(err);
      const now = Date.now();
      if (!(now - (logged.get(hostname) ?? 0) < LOG_EVERY_MS)) {
        logged.set(hostname, now);
        log.warn(`${hostname}: the system resolver said ${err.code}, but asking for IPv4 and IPv6 separately found ${list.map((x) => x.address).join(', ')} (a DNS server is answering the missing family with an error)`);
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    }, () => callback(err));
  });
}

// One address for a host (an IP is returned as it is).
export function lookupAddress(hostname, options = {}) {
  if (net.isIP(hostname)) return Promise.resolve({ address: hostname, family: net.isIP(hostname) });
  return new Promise((resolve, reject) => lookup(hostname, options, (err, address, family) => (err ? reject(err) : resolve({ address, family }))));
}
