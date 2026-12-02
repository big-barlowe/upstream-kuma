import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { Auth } from '../src/auth.js';
import { createApi } from '../src/api.js';

// Site
// ├ Router ─ NAS ─ Disk
// └ Printer
function setup() {
  const store = new Store(':memory:');
  const engine = new Engine({
    store,
    checkers: { ping: () => ({ ok: true, ping: 1, msg: 'ok' }), push: () => ({ ok: true, msg: 'ok' }) },
    notify: async () => [],
    schedule: () => null,
    cancel: () => {},
  });
  const icons = { describe: () => null, sync: () => {}, hasUpload: () => false, saveUpload: () => {} };
  const handle = createApi({ store, engine, icons, auth: new Auth({ store, mode: 'off' }) });
  const call = (method, path, body = {}) => handle({ method }, new URL(`http://x${path}`), body);
  const ids = {};
  const add = (name, parent) => {
    ids[name] = store.createMonitor({
      name, type: 'ping', config: { host: name }, interval: 60, retries: 0, retryInterval: 20,
      timeout: 5, resendInterval: 0, parentMode: 'all', active: true,
    });
    if (parent) store.addEdge(ids[parent], ids[name]);
  };
  add('Site');
  add('Router', 'Site');
  add('NAS', 'Router');
  add('Disk', 'NAS');
  add('Printer', 'Site');
  engine.reload();
  const tagsOf = (name) => store.monitorTagIds(ids[name]).sort();
  const latest = async () => (await call('GET', '/api/actions')).actions[0];
  const undo = async (id = null) => call('POST', `/api/actions/${id ?? (await latest()).id}/undo`);
  return { store, engine, call, ids, tagsOf, latest, undo };
}

test('tagging downstream is one action, and undoing it removes only what it added', async () => {
  const { call, ids, tagsOf, latest, undo, store } = setup();
  const home = await call('POST', '/api/tags', { name: 'Home', color: '#38bdf8' });
  await call('POST', `/api/tags/${home.id}/apply`, { monitorIds: [ids.NAS] }); // NAS had it already
  await call('POST', `/api/tags/${home.id}/apply`, { monitorIds: [ids.Site], downstream: true });
  const a = await latest();
  assert.equal(a.summary, 'Tagged 4 monitors with Home');
  assert.deepEqual(a.parts, ['Tagged 4 monitors with ', { kind: 't', id: home.id, name: 'Home' }]);
  assert.equal(a.count, 4);
  assert.equal(a.actor, null); // AUTH=off: nobody in particular
  const detail = await call('GET', `/api/actions/${a.id}`);
  assert.deepEqual(detail.changes.find((c) => c.name === 'Router').fields, [{ label: 'Tags', ref: 't', add: [{ id: home.id, name: 'Home' }], remove: [] }]);

  // later, by hand: Printer loses the tag again
  store.untagMonitor(ids.Printer, home.id);

  // the preview says what would happen and changes nothing
  const preview = await call('POST', `/api/actions/${a.id}/undo`, { dryRun: true });
  assert.deepEqual(preview.changes.map((c) => c.name).sort(), ['Disk', 'Router', 'Site']);
  assert.deepEqual(preview.skipped, []);
  assert.deepEqual(tagsOf('Router'), [home.id]);

  const res = await undo(a.id);
  assert.equal(res.ok, true);
  for (const n of ['Site', 'Router', 'Disk', 'Printer']) assert.deepEqual(tagsOf(n), [], n);
  assert.deepEqual(tagsOf('NAS'), [home.id], 'tagged before the action, so it keeps it');

  const [u, orig] = (await call('GET', '/api/actions')).actions;
  assert.equal(u.summary, 'Undid “Tagged 4 monitors with Home”');
  assert.deepEqual(u.parts, ['Undid “Tagged 4 monitors with ', { kind: 't', id: home.id, name: 'Home' }, '”']);
  assert.equal(orig.undone.id, u.id);
  await assert.rejects(undo(a.id), /already been undone/);

  // undoing the undo redoes it
  await undo(u.id);
  assert.equal((await latest()).summary, 'Redid “Tagged 4 monitors with Home”');
  for (const n of ['Site', 'Router', 'Disk']) assert.deepEqual(tagsOf(n), [home.id], n);
  const list = (await call('GET', '/api/actions')).actions;
  assert.equal(list.find((x) => x.id === a.id).undone, null, 'in effect again');
});

test('a bulk edit undoes field by field, leaving monitors changed since alone', async () => {
  const { call, ids, store, latest, undo } = setup();
  await call('POST', '/api/monitors/bulk', { ids: [ids.Router, ids.NAS, ids.Printer], set: { interval: 30, retries: 3 } });
  assert.equal((await latest()).summary, 'Changed check interval, retries on 3 monitors');
  // someone sets Printer's interval again afterwards
  store.updateMonitor(ids.Printer, { interval: 90 });
  const preview = await call('POST', `/api/actions/${(await latest()).id}/undo`, { dryRun: true });
  assert.deepEqual(preview.skipped.map((s) => [s.name, s.reason]), [['Printer', 'Check interval changed since']]);
  await undo();
  assert.equal(store.getMonitor(ids.Router).interval, 60);
  assert.equal(store.getMonitor(ids.Router).retries, 0);
  assert.equal(store.getMonitor(ids.Printer).interval, 90, 'kept');
  assert.equal(store.getMonitor(ids.Printer).retries, 0, 'its other field still goes back');
});

test('pausing is logged and undone; changes that change nothing are not logged', async () => {
  const { call, ids, store, engine, latest, undo } = setup();
  await call('POST', `/api/monitors/${ids.NAS}/pause`);
  assert.equal((await latest()).summary, 'Paused NAS');
  await call('POST', `/api/monitors/${ids.NAS}/pause`); // already paused
  assert.equal((await call('GET', '/api/actions')).actions.length, 1);
  await undo();
  assert.equal(store.getMonitor(ids.NAS).active, true);
  assert.equal(engine.monitors.get(ids.NAS).active, true, 'the engine was reloaded');
});

test('undoing a delete puts the monitor back with its id, place, children, tags and push token', async () => {
  const { call, ids, store, engine, tagsOf, latest, undo } = setup();
  const t = await call('POST', '/api/tags', { name: 'Core', color: '#38bdf8' });
  await call('POST', `/api/tags/${t.id}/apply`, { monitorIds: [ids.NAS] });
  await call('PUT', `/api/monitors/${ids.NAS}`, { type: 'push' });
  const token = store.getMonitor(ids.NAS).pushToken;
  assert.ok(token);
  await call('DELETE', `/api/monitors/${ids.NAS}`);
  assert.equal((await latest()).summary, 'Deleted NAS');
  assert.equal(store.getMonitor(ids.NAS), null);
  await undo();
  const nas = store.getMonitor(ids.NAS);
  assert.equal(nas.name, 'NAS');
  assert.equal(nas.pushToken, token);
  assert.deepEqual(engine.graph.parentsOf(ids.NAS), [ids.Router]);
  assert.deepEqual(engine.graph.parentsOf(ids.Disk), [ids.NAS], 'its child is under it again');
  assert.deepEqual(tagsOf('NAS'), [t.id]);
});

test('undoing a create deletes the monitor, unless it changed since', async () => {
  const { call, ids, store, latest, undo } = setup();
  const m = await call('POST', '/api/monitors', { name: 'Camera', type: 'ping', config: { host: 'cam' }, parentIds: [ids.Site] });
  const added = await latest();
  assert.equal(added.summary, 'Added Camera');
  await call('PUT', `/api/monitors/${m.id}`, { name: 'Camera 1' });
  assert.equal((await latest()).summary, 'Edited Camera 1 (was Camera)');
  const preview = await call('POST', `/api/actions/${added.id}/undo`, { dryRun: true });
  assert.deepEqual(preview.changes, []);
  assert.deepEqual(preview.skipped.map((s) => s.reason), ['changed since, so it was kept']);
  await assert.rejects(undo(added.id), /Nothing left to undo: Camera changed since/);
  // undo the rename first, then the create can go
  await undo();
  await undo(added.id);
  assert.equal(store.getMonitor(m.id), null);
});

test('undoing a tag delete brings the tag back under its id, on its monitors and in its rules', async () => {
  const { call, ids, store, tagsOf, latest, undo } = setup();
  const ch = await call('POST', '/api/notifications', { name: 'Mail', type: 'email', config: {} });
  const t = await call('POST', '/api/tags', { name: 'Lab', color: '#a78bfa' });
  await call('POST', `/api/tags/${t.id}/apply`, { monitorIds: [ids.Router, ids.Printer] });
  const rule = await call('POST', '/api/rules', { channelIds: [ch.id], tagIds: [t.id] });
  assert.equal((await latest()).summary, 'Added Rule → Mail');
  await call('DELETE', `/api/tags/${t.id}`);
  assert.equal((await latest()).summary, 'Deleted tag Lab (from 2 monitors)');
  await undo();
  assert.equal(store.getTag(t.id).name, 'Lab');
  assert.deepEqual(tagsOf('Router'), [t.id]);
  assert.deepEqual(tagsOf('Printer'), [t.id]);
  assert.deepEqual(store.getRule(rule.id).tagIds, [t.id]);
});

test('undoing a rename puts the name back in rule expressions too', async () => {
  const { call, store, latest, undo } = setup();
  const ch = await call('POST', '/api/notifications', { name: 'Mail', type: 'email', config: {} });
  const t = await call('POST', '/api/tags', { name: 'Lab', color: '#a78bfa' });
  const rule = await call('POST', '/api/rules', { channelIds: [ch.id], tagExpr: 'Lab' });
  await call('PUT', `/api/tags/${t.id}`, { name: 'Test lab' });
  assert.equal((await latest()).summary, 'Renamed tag Lab to Test lab');
  assert.equal(store.getRule(rule.id).tagExpr, 'Test lab');
  await undo();
  assert.equal(store.getTag(t.id).name, 'Lab');
  assert.equal(store.getRule(rule.id).tagExpr, 'Lab');
});

test('undoing a move puts parents back, and refuses to make a loop', async () => {
  const { call, ids, engine, latest, undo } = setup();
  await call('POST', `/api/monitors/${ids.NAS}/move`, { fromParentId: ids.Router, toParentId: ids.Printer });
  const moved = await latest();
  assert.equal(moved.summary, 'Moved NAS under Printer');
  assert.deepEqual(moved.parts, ['Moved ', { kind: 'm', id: ids.NAS, name: 'NAS' }, ' under ', { kind: 'm', id: ids.Printer, name: 'Printer' }]);
  // later: Router goes under Disk (fine now that NAS isn't under Router)
  await call('POST', `/api/monitors/${ids.Router}/move`, { fromParentId: ids.Site, toParentId: ids.Disk });
  await assert.rejects(undo(moved.id), /would make a loop/);
  assert.deepEqual(engine.graph.parentsOf(ids.NAS), [ids.Printer], 'nothing changed');
  await undo(); // Router back under Site
  await undo(moved.id);
  assert.deepEqual(engine.graph.parentsOf(ids.NAS), [ids.Router]);
});

test('deleting a problem definition and the rule it emptied is undone in one go', async () => {
  const { call, store, undo } = setup();
  const ch = await call('POST', '/api/notifications', { name: 'Mail', type: 'email', config: {} });
  const p = await call('POST', '/api/problems', {
    name: 'Hot', severity: 'warning', config: { readings: [{ source: 'cpu', op: '>', value: 90 }], checks: 1 },
  });
  const rule = await call('POST', '/api/rules', { channelIds: [ch.id], problemIds: [p.id] });
  const res = await call('DELETE', `/api/problems/${p.id}`);
  assert.equal(res.rulesDeleted, 1);
  await undo();
  assert.equal(store.getProblem(p.id).name, 'Hot');
  assert.deepEqual(store.getRule(rule.id).problemIds, [p.id]);
});

test('channel settings are not shown in the log', async () => {
  const { call, latest } = setup();
  const ch = await call('POST', '/api/notifications', { name: 'Hook', type: 'webhook', config: { url: 'https://a.example/secret' } });
  await call('PUT', `/api/notifications/${ch.id}`, { name: 'Hook', type: 'webhook', config: { url: 'https://a.example/other' } });
  const d = await call('GET', `/api/actions/${(await latest()).id}`);
  assert.deepEqual(d.changes[0].fields, [{ label: 'Url', from: '•••', to: 'changed' }]);
  assert.doesNotMatch(JSON.stringify(d), /secret|other/);
});

test('the log keeps 30 days and pages back', async () => {
  const { call, store, ids } = setup();
  store.addAction({ at: Date.now() - 31 * 86400000, kind: 'monitor', summary: 'Old', changes: [] });
  for (let i = 0; i < 3; i++) await call('POST', `/api/monitors/${ids.NAS}/${i % 2 ? 'resume' : 'pause'}`);
  const { actions, days } = await call('GET', '/api/actions');
  assert.equal(days, 30);
  assert.deepEqual(actions.map((a) => a.summary), ['Paused NAS', 'Resumed NAS', 'Paused NAS']);
  const older = await call('GET', `/api/actions?before=${actions[1].id}`);
  assert.deepEqual(older.actions.map((a) => a.summary), ['Paused NAS']);
});
