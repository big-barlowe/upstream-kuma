// The Actions log: what each change made through the app did, so it can be
// undone.
//
// A change is recorded as a diff between the configuration before and after
// it (captureState → diffStates). The configuration is a map of entities,
// keyed by kind and id:
//   m:<id>  monitor: its settings (config flattened to `config.<key>`),
//           `parents` and `tags` (sorted id lists)
//   t:<id>  tag           r:<id>  notification rule
//   p:<id>  problem definition    c:<id>  notification channel
//   u:<id>  an account's scope (only ever changed, by tag renames)
// A change is { key, name, fields: { f: { b?, a? } } } for an update (b/a
// absent = the field wasn't there), { key, name, after } for something
// created and { key, name, before, blob? } for something deleted (blob: an
// uploaded icon, which the delete took with it).
//
// Undoing (undoChanges) reverses only what still looks the way the action
// left it: a field someone changed again since is left alone and reported,
// and tags and parents are undone as additions and removals, so later ones
// stay. Undoing is itself recorded, so it can be undone (redone) in turn.

import { Graph } from './graph.js';
import { HttpError } from './validate.js';
import { DISPLAY_KEYS } from './checkers/snmp.js';

export const ACTION_DAYS = 30;

const ids = (list) => [...new Set(list)].sort((a, b) => a - b);
const flat = (config) => Object.fromEntries(Object.entries(config ?? {}).map(([k, v]) => [`config.${k}`, v]));
const unflat = (e) => Object.fromEntries(Object.entries(e).filter(([k]) => k.startsWith('config.')).map(([k, v]) => [k.slice(7), v]));
const without = (e, ...keys) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k) && !k.startsWith('config.')));

// JSON with sorted keys, so equal values compare equal.
const stable = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const same = (a, b) => a === b || stable(a) === stable(b);

const kindOf = (key) => key.slice(0, key.indexOf(':'));
const idOf = (key) => Number(key.slice(key.indexOf(':') + 1));

// Fields undone as additions and removals rather than as a whole.
const SETS = new Set(['parents', 'tags']);

export function captureState(store) {
  const s = new Map();
  const parents = new Map();
  for (const e of store.listEdges()) {
    if (!parents.has(e.childId)) parents.set(e.childId, []);
    parents.get(e.childId).push(e.parentId);
  }
  const tagMap = store.monitorTagMap();
  for (const { id, config, ...m } of store.listMonitors()) {
    s.set(`m:${id}`, { ...m, ...flat(config), parents: ids(parents.get(id) ?? []), tags: ids(tagMap.get(id) ?? []) });
  }
  const positions = store.tagPositions();
  for (const { id, ...t } of store.listTags()) s.set(`t:${id}`, { ...t, position: positions.get(id) ?? 0 });
  for (const { id, ...r } of store.listRules()) s.set(`r:${id}`, r);
  for (const { id, config, ...p } of store.listProblems()) s.set(`p:${id}`, { ...p, ...flat(config) });
  for (const { id, config, ...c } of store.listNotifications()) s.set(`c:${id}`, { ...c, ...flat(config) });
  for (const u of store.listUsers()) s.set(`u:${u.id}`, { username: u.username, scope: u.scope });
  return s;
}

// What to call an entity in the log.
function nameOf(key, e, state) {
  switch (kindOf(key)) {
    case 'r': {
      const names = (e.channelIds ?? []).map((id) => state.get(`c:${id}`)?.name).filter(Boolean);
      return names.length ? `Rule → ${names.join(', ')}` : `Rule #${idOf(key)}`;
    }
    case 'u': return e.username;
    default: return e.name ?? key;
  }
}

export function diffStates(a, b) {
  const out = [];
  for (const [key, x] of a) {
    const y = b.get(key);
    if (!y) {
      if (kindOf(key) !== 'u') out.push({ key, name: nameOf(key, x, a), before: x });
      continue;
    }
    const fields = {};
    for (const f of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (same(x[f], y[f])) continue;
      fields[f] = {};
      if (f in x) fields[f].b = x[f];
      if (f in y) fields[f].a = y[f];
    }
    if (Object.keys(fields).length) out.push({ key, name: nameOf(key, y, b), fields });
  }
  for (const [key, y] of b) if (!a.has(key) && kindOf(key) !== 'u') out.push({ key, name: nameOf(key, y, b), after: y });
  return out;
}

// Uploaded icons that a change may take with it (a delete, or switching the
// icon away from the upload), read beforehand: keys -> { mime, data (base64) }.
export function keepBlobs(store, keys) {
  const out = new Map();
  for (const key of keys) {
    const kind = kindOf(key);
    const id = idOf(key);
    if (kind === 'm' && store.getMonitor(id)?.icon === 'upload') {
      const i = store.getIcon(id);
      if (i) out.set(key, { mime: i.mime, data: Buffer.from(i.data).toString('base64') });
    } else if (kind === 't' && store.getTag(id)?.icon === 'upload') {
      const i = store.getTagIcon(id);
      if (i) out.set(key, { mime: i.mime, data: Buffer.from(i.data).toString('base64') });
    }
  }
  return out;
}

// Attach kept icons to the changes that lost them.
export function attachBlobs(changes, blobs) {
  for (const c of changes) {
    const blob = blobs.get(c.key);
    if (!blob) continue;
    if (c.before?.icon === 'upload' || c.fields?.icon?.b === 'upload' || c.fields?.iconV) c.blob = blob;
  }
  return changes;
}

const blobImage = (blob) => ({ mime: blob.mime, data: Buffer.from(blob.data, 'base64') });

// The monitor keys a change could touch, for keepBlobs.
export const keysOf = (kind, list) => list.map((id) => `${kind}:${id}`);

// Reverse `changes` (run inside a transaction). Returns what it skipped
// ([{ key, name, reason }]), the monitor icons to save once committed
// (IconCache keeps metadata in memory) and which kinds of thing it touched.
export function undoChanges(store, changes) {
  const skipped = [];
  const uploads = [];
  const skip = (c, reason) => skipped.push({ key: c.key, name: c.name, reason });
  const deleted = changes.filter((c) => 'before' in c);
  const created = changes.filter((c) => 'after' in c);
  const updated = changes.filter((c) => 'fields' in c);
  const of = (list, kind) => list.filter((c) => kindOf(c.key) === kind);

  // 1. Put back what the action deleted, under the same ids: tags, channels
  //    and problems first (rules and monitors refer to them), then monitors,
  //    then their places and tags (some may be each other's parents), rules.
  let now = captureState(store);
  const back = [];
  for (const kind of ['t', 'c', 'p', 'm', 'r']) {
    for (const c of of(deleted, kind)) {
      if (now.has(c.key)) continue;
      const id = idOf(c.key);
      const e = c.before;
      try {
        if (kind === 't') {
          if (store.findTagByName(e.name)) {
            skip(c, `there is a tag called “${e.name}” again`);
            continue;
          }
          store.restoreTag(id, e);
          if (c.blob) store.setTagIcon(id, blobImage(c.blob), e.iconV);
        } else if (kind === 'c') store.restoreNotification(id, { ...without(e), config: unflat(e) });
        else if (kind === 'p') store.restoreProblem(id, { ...without(e), config: unflat(e) });
        else if (kind === 'r') store.restoreRule(id, e);
        else if (kind === 'm') {
          store.restoreMonitor(id, { ...without(e, 'parents', 'tags'), config: unflat(e) });
          if (c.blob && e.icon === 'upload') uploads.push({ id, img: blobImage(c.blob) });
          back.push(c);
        }
      } catch (err) {
        skip(c, `couldn't be put back (${err.message})`);
      }
    }
  }
  const monitorIds = new Set(store.listMonitors().map((m) => m.id));
  const tagIds = new Set(store.listTags().map((t) => t.id));
  for (const c of back) {
    const id = idOf(c.key);
    store.setParents(id, c.before.parents.filter((p) => monitorIds.has(p) && p !== id));
    store.setMonitorTags(id, c.before.tags.filter((t) => tagIds.has(t)));
  }

  // 2. Changes: a field goes back only if it still has the value the action
  //    gave it. Tags and parents: remove what it added, add back what it removed.
  now = captureState(store);
  for (const c of updated) {
    const kind = kindOf(c.key);
    const id = idOf(c.key);
    const cur = now.get(c.key);
    if (!cur) {
      skip(c, 'deleted since');
      continue;
    }
    const patch = {};
    const drop = [];
    const changedSince = [];
    for (const [f, v] of Object.entries(c.fields)) {
      if (SETS.has(f)) {
        const added = (v.a ?? []).filter((x) => !(v.b ?? []).includes(x));
        const removed = (v.b ?? []).filter((x) => !(v.a ?? []).includes(x));
        const live = f === 'tags' ? tagIds : monitorIds;
        const next = ids([...cur[f].filter((x) => !added.includes(x)), ...removed.filter((x) => live.has(x) && (f === 'tags' || x !== id))]);
        if (!same(next, cur[f])) patch[f] = next;
      } else if (same(cur[f], v.a)) {
        if ('b' in v) patch[f] = v.b;
        else drop.push(f);
      } else if (!same(cur[f], v.b)) changedSince.push(f);
    }
    if (changedSince.length) skip(c, `${changedSince.map(fieldLabel).join(', ')} changed since`);
    if (!Object.keys(patch).length && !drop.length) continue;
    const next = { ...cur, ...patch };
    for (const f of drop) delete next[f];
    if (kind === 'm') {
      const m = { ...without(next, 'parents', 'tags', 'pushToken', 'createdAt'), config: unflat(next) };
      store.updateMonitor(id, m);
      const checked = (e) => stable(Object.entries(unflat(e)).filter(([k]) => !DISPLAY_KEYS.includes(k)));
      if (cur.type !== next.type || checked(cur) !== checked(next)) store.clearMonitorData(id);
      if ('pushToken' in patch) store.setPushToken(id, patch.pushToken);
      if (patch.parents) store.setParents(id, patch.parents);
      if (patch.tags) store.setMonitorTags(id, patch.tags);
      if (c.blob && next.icon === 'upload' && cur.icon !== 'upload') uploads.push({ id, img: blobImage(c.blob) });
    } else if (kind === 't') {
      try {
        store.updateTag(id, next);
      } catch {
        skip(c, `there is another tag called “${next.name}”`);
        continue;
      }
      if ('position' in patch) store.setTagPosition(id, next.position);
      if (c.blob && next.icon === 'upload') store.setTagIcon(id, blobImage(c.blob), next.iconV);
    } else if (kind === 'r') store.updateRule(id, next);
    else if (kind === 'p') store.updateProblem(id, { ...without(next), config: unflat(next) });
    else if (kind === 'c') store.updateNotification(id, { ...without(next), config: unflat(next) });
    else if (kind === 'u') store.updateUser(id, { scope: next.scope });
  }

  // 3. Delete what the action created, unless it has changed since (that
  //    would throw away later work). Rules and monitors before what they use.
  now = captureState(store);
  for (const kind of ['r', 'm', 'p', 'c', 't']) {
    for (const c of of(created, kind)) {
      const cur = now.get(c.key);
      if (!cur) continue;
      if (!same(cur, c.after)) {
        skip(c, 'changed since, so it was kept');
        continue;
      }
      const id = idOf(c.key);
      if (kind === 'r') store.deleteRule(id);
      else if (kind === 'm') store.deleteMonitor(id);
      else if (kind === 'p') store.deleteProblem(id);
      else if (kind === 'c') store.deleteNotification(id);
      else if (kind === 't') store.deleteTag(id);
    }
  }

  const graph = new Graph(store.listMonitors().map((m) => m.id), store.listEdges());
  if (graph.hasCycle()) throw new HttpError(409, 'Undoing this would make a loop with changes made since, so nothing was changed');
  return { skipped, uploads };
}

// ---- describing changes, for the page --------------------------------------

const LABELS = {
  name: 'Name', type: 'Type', interval: 'Check interval', retries: 'Retries', retryInterval: 'Retry interval',
  timeout: 'Timeout', resendInterval: 'Reminder interval', parentMode: 'Upstream', active: 'State',
  description: 'Description', icon: 'Icon', iconSize: 'Icon size', parents: 'Parents', tags: 'Tags', pushToken: 'Push token',
  color: 'Colour', position: 'Order', iconV: 'Icon image', channelIds: 'Channels', problemIds: 'Problems', tagIds: 'Tags',
  tagMatch: 'Tag match', tagExpr: 'Tag expression', downstream: 'Downstream', minSeverity: 'Severity', severity: 'Severity',
  kind: 'Kind', scope: 'Can see',
};
const SECONDS = new Set(['interval', 'retryInterval', 'timeout', 'resendInterval']);

export function fieldLabel(f) {
  if (LABELS[f]) return LABELS[f];
  const k = f.startsWith('config.') ? f.slice(7) : f;
  return k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (x) => x.toUpperCase());
}

function show(f, v, names) {
  if (v === undefined) return '(not set)';
  if (f === 'active') return v ? 'active' : 'paused';
  if (SECONDS.has(f)) return `${v}s`;
  if (f === 'iconSize') return `${v}%`;
  if (f === 'iconV') return v ? 'uploaded' : 'none';
  if (f === 'parentMode') return v === 'any' ? 'blocked when all parents are down' : 'blocked when any parent is down';
  if (f === 'channelIds') return v.map((id) => names.get(`c:${id}`) ?? `#${id}`).join(', ') || '(none)';
  if (f === 'problemIds') return v.map((id) => names.get(`p:${id}`) ?? `#${id}`).join(', ') || 'any';
  if (f === 'tagIds') return v.map((id) => names.get(`t:${id}`) ?? `#${id}`).join(', ') || '(none)';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (v === '' || v === null) return '(none)';
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

// Summaries name tags and monitors through references, which the page draws
// as a tag's pill or a monitor's box: \uE000<t|m><id>\uE001<name>\uE002
// (private-use characters, taken out of names). The name is the one it had
// then. An undo's summary quotes the summary it undoes, references and all.
const REF = /\uE000([tm])(\d+)\uE001([^\uE002]*)\uE002/g;
export const ref = (kind, id, name) => `\uE000${kind}${id}\uE001${String(name ?? `#${id}`).replace(/[\uE000-\uE002]/g, '')}\uE002`;
export const summaryText = (s) => s.replace(REF, '$3');
// ['Tagged 4 monitors with ', { kind: 't', id: 5, name: 'ORANGE' }]
export function summaryParts(s) {
  const parts = [];
  let at = 0;
  for (const m of s.matchAll(REF)) {
    if (m.index > at) parts.push(s.slice(at, m.index));
    parts.push({ kind: m[1], id: Number(m[2]), name: m[3] });
    at = m.index + m[0].length;
  }
  if (at < s.length) parts.push(s.slice(at));
  return parts;
}

const TYPES = { m: 'Monitor', t: 'Tag', r: 'Notification rule', p: 'Problem definition', c: 'Channel', u: 'Account' };

// Changes as the page shows them: [{ type, kind, id, name, what: 'added' |
// 'deleted' | 'changed', fields: [{ label, from, to } | { label, ref, add, remove }] }],
// add/remove being [{ id, name }] of tags (ref 't') or monitors (ref 'm').
// Names of tags and monitors come from the configuration now, else from the
// changes themselves (something deleted).
export function describeChanges(changes, state) {
  const names = new Map();
  for (const [key, e] of state) names.set(key, nameOf(key, e, state));
  for (const c of changes) if (!names.has(c.key)) names.set(c.key, c.name);
  const nameList = (kind, list) => list.map((id) => ({ id, name: names.get(`${kind}:${id}`) ?? `#${id}` }));
  return changes.map((c) => {
    const kind = kindOf(c.key);
    const out = { type: TYPES[kind] ?? kind, kind, id: idOf(c.key), name: c.name };
    if ('after' in c) return { ...out, what: 'added', fields: [] };
    if ('before' in c) return { ...out, what: 'deleted', fields: [] };
    const fields = Object.entries(c.fields).map(([f, v]) => {
      const label = fieldLabel(f);
      if (SETS.has(f)) {
        const ref = f === 'tags' ? 't' : 'm';
        return {
          label,
          ref,
          add: nameList(ref, (v.a ?? []).filter((x) => !(v.b ?? []).includes(x))),
          remove: nameList(ref, (v.b ?? []).filter((x) => !(v.a ?? []).includes(x))),
        };
      }
      // channel settings hold passwords and tokens
      if (kind === 'c' && f.startsWith('config.')) return { label, from: '•••', to: 'changed' };
      if (f === 'scope') return { label, from: 'before', to: 'changed' };
      return { label, from: show(f, v.b, names), to: show(f, v.a, names) };
    });
    return { ...out, what: 'changed', fields };
  });
}
