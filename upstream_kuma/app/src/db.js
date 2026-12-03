import { DEFAULT_CURVE } from '../public/js/retention.js';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

export const MIGRATIONS = [
  // v1
  `
  CREATE TABLE monitors (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    type            TEXT    NOT NULL,
    config          TEXT    NOT NULL DEFAULT '{}',
    interval        INTEGER NOT NULL DEFAULT 60,
    retries         INTEGER NOT NULL DEFAULT 1,
    retry_interval  INTEGER NOT NULL DEFAULT 20,
    timeout         INTEGER NOT NULL DEFAULT 10,
    resend_interval INTEGER NOT NULL DEFAULT 0,
    parent_mode     TEXT    NOT NULL DEFAULT 'all',
    active          INTEGER NOT NULL DEFAULT 1,
    description     TEXT    NOT NULL DEFAULT '',
    push_token      TEXT,
    created_at      INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX monitors_push_token ON monitors(push_token);

  CREATE TABLE monitor_edges (
    parent_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    child_id  INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    PRIMARY KEY (parent_id, child_id)
  );
  CREATE INDEX monitor_edges_child ON monitor_edges(child_id);

  CREATE TABLE heartbeats (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    status     INTEGER NOT NULL,
    time       INTEGER NOT NULL,
    ping       REAL,
    msg        TEXT    NOT NULL DEFAULT '',
    important  INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX heartbeats_monitor_time ON heartbeats(monitor_id, time);
  CREATE INDEX heartbeats_time ON heartbeats(time);
  CREATE INDEX heartbeats_important ON heartbeats(important, time) WHERE important = 1;

  CREATE TABLE notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    type       TEXT    NOT NULL,
    config     TEXT    NOT NULL DEFAULT '{}',
    is_default INTEGER NOT NULL DEFAULT 0,
    active     INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE monitor_notifications (
    monitor_id      INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    PRIMARY KEY (monitor_id, notification_id)
  );

  CREATE TABLE alerts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    time       INTEGER NOT NULL,
    monitor_id INTEGER REFERENCES monitors(id) ON DELETE SET NULL,
    kind       TEXT    NOT NULL,
    title      TEXT    NOT NULL,
    message    TEXT    NOT NULL,
    affected   TEXT    NOT NULL DEFAULT '[]',
    delivered  TEXT    NOT NULL DEFAULT '[]'
  );
  CREATE INDEX alerts_time ON alerts(time);

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v2: monitor icons. `icon` is the spec chosen in the UI (see icons.js);
  // `icons` caches the image bytes for favicons, image URLs and uploads.
  `
  ALTER TABLE monitors ADD COLUMN icon TEXT NOT NULL DEFAULT '';

  CREATE TABLE icons (
    monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
    source     TEXT    NOT NULL,
    mime       TEXT,
    data       BLOB,
    error      TEXT    NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL
  );
  `,
  // v3: tags (a name and a colour) and which monitors carry them.
  `
  CREATE TABLE tags (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    name  TEXT NOT NULL,
    color TEXT NOT NULL
  );
  CREATE UNIQUE INDEX tags_name ON tags(name COLLATE NOCASE);

  CREATE TABLE monitor_tags (
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (monitor_id, tag_id)
  );
  CREATE INDEX monitor_tags_tag ON monitor_tags(tag_id);
  `,
  // v4: a tag can give the monitors carrying it a default icon. `icon` is a
  // spec as for monitors; an uploaded image is kept with the tag.
  `
  ALTER TABLE tags ADD COLUMN icon TEXT NOT NULL DEFAULT '';
  ALTER TABLE tags ADD COLUMN icon_mime TEXT;
  ALTER TABLE tags ADD COLUMN icon_data BLOB;
  ALTER TABLE tags ADD COLUMN icon_updated_at INTEGER NOT NULL DEFAULT 0;
  `,
  // v5: the latest data a check collected (SNMP), as JSON.
  `
  CREATE TABLE monitor_data (
    monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
    updated_at INTEGER NOT NULL,
    data       TEXT NOT NULL
  );
  `,
  // v6: MIB modules uploaded to the MIB library, one row per module.
  `
  CREATE TABLE mibs (
    name     TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    text     TEXT NOT NULL,
    added_at INTEGER NOT NULL
  );
  `,
  // v7: notification rules. "Alert <channels> when <problems> for <tags>"
  // replaces choosing channels on each monitor. Problems are objects of their
  // own; for now there is the one built in (a monitor is down). The old
  // per-monitor choices become rules: a channel every monitor used is sent
  // everything, and a channel only some used gets a tag on those monitors.
  (db) => {
    db.exec(`
    CREATE TABLE problems (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      kind   TEXT NOT NULL,
      name   TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}'
    );
    INSERT INTO problems (kind, name, config) VALUES ('down', 'Monitor down', '{"recovery":true}');

    CREATE TABLE notification_rules (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_ids TEXT    NOT NULL DEFAULT '[]',
      problem_ids TEXT    NOT NULL DEFAULT '[]',
      tag_ids     TEXT    NOT NULL DEFAULT '[]',
      tag_match   TEXT    NOT NULL DEFAULT 'any',
      tag_expr    TEXT    NOT NULL DEFAULT '',
      downstream  INTEGER NOT NULL DEFAULT 1
    );
    `);
    const monitors = db.prepare('SELECT id FROM monitors').all().map((r) => r.id);
    const channels = db.prepare('SELECT id, name, is_default FROM notifications ORDER BY id').all();
    const uses = new Map(channels.map((c) => [c.id, []]));
    for (const r of db.prepare('SELECT monitor_id, notification_id FROM monitor_notifications ORDER BY monitor_id').all()) {
      uses.get(r.notification_id)?.push(r.monitor_id);
    }
    const everyone = [];
    const groups = new Map(); // the same monitors -> channels
    for (const c of channels) {
      const ids = uses.get(c.id);
      if (monitors.length ? ids.length === monitors.length : c.is_default) everyone.push(c.id);
      else if (ids.length) {
        const key = ids.join(',');
        if (!groups.has(key)) groups.set(key, { monitors: ids, channels: [] });
        groups.get(key).channels.push(c);
      }
    }
    const addRule = db.prepare('INSERT INTO notification_rules (channel_ids, tag_ids, downstream) VALUES (?, ?, ?)');
    if (everyone.length) addRule.run(JSON.stringify(everyone), '[]', 1);
    const taken = new Set(db.prepare('SELECT name FROM tags').all().map((t) => t.name.toLowerCase()));
    const addTag = db.prepare("INSERT INTO tags (name, color) VALUES (?, '#94a3b8')");
    const tagMonitor = db.prepare('INSERT OR IGNORE INTO monitor_tags (monitor_id, tag_id) VALUES (?, ?)');
    for (const g of groups.values()) {
      const base = `Alerts: ${g.channels.map((c) => c.name).join(', ')}`;
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
      taken.add(name.toLowerCase());
      const tagId = Number(addTag.run(name).lastInsertRowid);
      for (const m of g.monitors) tagMonitor.run(m, tagId);
      // Before, only the monitor at fault chose; keep it that way.
      addRule.run(JSON.stringify(g.channels.map((c) => c.id)), JSON.stringify([tagId]), 0);
    }
    db.exec('DROP TABLE monitor_notifications; ALTER TABLE notifications DROP COLUMN is_default;');
  },
  // v8: problems get a severity, and value problems (kind 'value') keep an
  // open/ok/unknown state per monitor. Rules can ask for "this severe or worse".
  `
  ALTER TABLE problems ADD COLUMN severity TEXT NOT NULL DEFAULT 'warning';
  UPDATE problems SET severity = 'severe' WHERE kind = 'down';
  CREATE TABLE problem_state (
    problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    state      TEXT    NOT NULL,
    since      INTEGER NOT NULL,
    value      TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (problem_id, monitor_id)
  );
  ALTER TABLE notification_rules ADD COLUMN min_severity TEXT NOT NULL DEFAULT '';
  ALTER TABLE alerts ADD COLUMN problem_id INTEGER;
  ALTER TABLE alerts ADD COLUMN severity TEXT;
  `,
  // v9: tags have an order (Settings → Tags → Edit), which decides whose icon
  // a monitor with several tags gets. Existing tags keep their name order.
  `
  ALTER TABLE tags ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
  UPDATE tags SET position = 1 + (SELECT COUNT(*) FROM tags o WHERE o.name COLLATE NOCASE < tags.name COLLATE NOCASE);
  `,
  // v10: how big a monitor's image icon is drawn, in percent of the usual size.
  `
  ALTER TABLE monitors ADD COLUMN icon_size INTEGER NOT NULL DEFAULT 100;
  `,
  // v11: accounts. An admin can do everything; a viewer sees the monitors its
  // scope (a tag filter, JSON {all, tagIds, tagMatch, tagExpr}) matches, and
  // what is upstream of them, and changes nothing. `password` is a scrypt hash
  // (null: signs in by SSO only); `oidc_sub` is "<issuer> <sub>" once linked.
  // Sessions store the SHA-256 of the cookie's token, never the token.
  `
  CREATE TABLE users (
    id         INTEGER PRIMARY KEY,
    username   TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    name       TEXT    NOT NULL DEFAULT '',
    email      TEXT    NOT NULL DEFAULT '',
    role       TEXT    NOT NULL DEFAULT 'viewer',
    password   TEXT,
    oidc_sub   TEXT    UNIQUE,
    scope      TEXT    NOT NULL DEFAULT '{}',
    active     INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_login INTEGER
  );
  CREATE TABLE sessions (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    seen_at    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  `,
  // v12: who a linked SSO identity is (its email, else its username), as the
  // provider said at the last sign-in, so the Users page can show it.
  `
  ALTER TABLE users ADD COLUMN oidc_name TEXT NOT NULL DEFAULT '';
  `,
  // v13: a monitor's alerts, newest first, to find the ones a resolved alert
  // answers (Store.openEpisode).
  `
  CREATE INDEX alerts_monitor ON alerts(monitor_id, time);
  `,
  // v14: an account's Google identity ("<issuer> <sub>") and who it is, kept
  // apart from the other provider's, so one account can have both.
  `
  ALTER TABLE users ADD COLUMN google_sub TEXT;
  ALTER TABLE users ADD COLUMN google_name TEXT NOT NULL DEFAULT '';
  CREATE UNIQUE INDEX users_google_sub ON users(google_sub);
  `,
  // v15: devices signed up for Web push (webpush.js): a browser's push
  // subscription (endpoint and keys), the account it belongs to, the address
  // it signed up at (the VAPID contact), and the push channels it wants.
  `
  CREATE TABLE push_devices (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint    TEXT    NOT NULL UNIQUE,
    p256dh      TEXT    NOT NULL,
    auth        TEXT    NOT NULL,
    origin      TEXT    NOT NULL DEFAULT '',
    name        TEXT    NOT NULL DEFAULT '',
    channel_ids TEXT    NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL,
    last_ok     INTEGER,
    last_error  TEXT    NOT NULL DEFAULT ''
  );
  CREATE INDEX push_devices_user ON push_devices(user_id);
  `,
  // v16: the Actions log (actions.js): what each change through the app did,
  // as a diff of what it touched, so it can be undone. `undoes` is the action
  // an undo reversed; `undone_by` the undo that reversed this one. Kept 30 days.
  `
  CREATE TABLE actions (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER NOT NULL,
    actor     TEXT,
    kind      TEXT    NOT NULL,
    summary   TEXT    NOT NULL,
    count     INTEGER NOT NULL,
    changes   TEXT    NOT NULL,
    undoes    INTEGER,
    undone_by INTEGER
  );
  CREATE INDEX actions_at ON actions(at);
  `,
  // v17: resource history (resources.js): what a monitor's Resources card
  // showed (CPU, memory, disks, as % used), at most once a minute, as JSON
  // {label: percent}. `span` is how long a row stands for: the check
  // interval at first; thinning (engine #thin, public/js/retention.js)
  // merges old rows into one per span, {label: [avg, min, max, n]}, timed
  // at the span's middle.
  `
  CREATE TABLE resource_history (
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    time       INTEGER NOT NULL,
    span       INTEGER NOT NULL DEFAULT 60000,
    data       TEXT    NOT NULL
  );
  CREATE INDEX resource_history_monitor_time ON resource_history(monitor_id, time);
  CREATE INDEX resource_history_time ON resource_history(time);
  `,
];

const TAG_COLS = 'id, name, color, icon, icon_updated_at AS iconV';

export const DEFAULT_SETTINGS = {
  retentionDays: 90,
  // how resource history thins with age (public/js/retention.js)
  resourceHistory: DEFAULT_CURVE,
  // the address people open Upstream Kuma at, for links in alerts
  publicUrl: '',
};

const MONITOR_FIELDS = {
  name: 'name',
  type: 'type',
  interval: 'interval',
  retries: 'retries',
  retryInterval: 'retry_interval',
  timeout: 'timeout',
  resendInterval: 'resend_interval',
  parentMode: 'parent_mode',
  active: 'active',
  description: 'description',
  icon: 'icon',
  iconSize: 'icon_size',
};

function rowToMonitor(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    config: JSON.parse(r.config),
    interval: r.interval,
    retries: r.retries,
    retryInterval: r.retry_interval,
    timeout: r.timeout,
    resendInterval: r.resend_interval,
    parentMode: r.parent_mode,
    active: Boolean(r.active),
    description: r.description,
    icon: r.icon,
    iconSize: r.icon_size,
    pushToken: r.push_token,
    createdAt: r.created_at,
  };
}

const USER_COLS = 'id, username, name, email, role, password, oidc_sub, oidc_name, google_sub, google_name, scope, active, created_at, last_login';
// A provider's column for the identity linked to an account.
const SUB_COL = { oidc: 'oidc_sub', google: 'google_sub' };

function rowToUser(r) {
  return {
    id: r.id,
    username: r.username,
    name: r.name,
    email: r.email,
    role: r.role === 'admin' ? 'admin' : 'viewer',
    passwordHash: r.password ?? null,
    oidcSub: r.oidc_sub ?? null,
    oidcName: r.oidc_sub ? r.oidc_name : '',
    googleSub: r.google_sub ?? null,
    googleName: r.google_sub ? r.google_name : '',
    scope: { all: false, tagIds: [], tagMatch: 'any', tagExpr: '', ...JSON.parse(r.scope) },
    active: Boolean(r.active),
    createdAt: r.created_at,
    lastLogin: r.last_login ?? null,
  };
}

function rowToPushDevice(r) {
  return {
    id: r.id,
    userId: r.user_id,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    auth: r.auth,
    origin: r.origin,
    name: r.name,
    channelIds: JSON.parse(r.channel_ids),
    createdAt: r.created_at,
    lastOk: r.last_ok ?? null,
    lastError: r.last_error,
  };
}

function rowToNotification(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    config: JSON.parse(r.config),
    active: Boolean(r.active),
  };
}

function rowToRule(r) {
  return {
    id: r.id,
    channelIds: JSON.parse(r.channel_ids),
    problemIds: JSON.parse(r.problem_ids),
    minSeverity: r.min_severity ?? '',
    tagIds: JSON.parse(r.tag_ids),
    tagMatch: r.tag_match,
    tagExpr: r.tag_expr,
    downstream: Boolean(r.downstream),
  };
}

const rowToProblem = (r) => ({ id: r.id, kind: r.kind, name: r.name, severity: r.kind === 'down' ? 'severe' : r.severity, config: JSON.parse(r.config) });

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    this.migrate();
    this.stmts = new Map();
  }

  migrate() {
    const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        if (typeof MIGRATIONS[v] === 'function') MIGRATIONS[v](this.db);
        else this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  // Cached prepared statements.
  q(sql) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this.db.close();
  }

  // ---- monitors -----------------------------------------------------------

  listMonitors() {
    return this.q('SELECT * FROM monitors ORDER BY name COLLATE NOCASE').all().map(rowToMonitor);
  }

  getMonitor(id) {
    const r = this.q('SELECT * FROM monitors WHERE id = ?').get(id);
    return r ? rowToMonitor(r) : null;
  }

  getMonitorByPushToken(token) {
    const r = this.q('SELECT * FROM monitors WHERE push_token = ?').get(token);
    return r ? rowToMonitor(r) : null;
  }

  createMonitor(m) {
    const pushToken = m.type === 'push' ? crypto.randomBytes(12).toString('hex') : null;
    const res = this.q(
      `INSERT INTO monitors (name, type, config, interval, retries, retry_interval, timeout,
         resend_interval, parent_mode, active, description, icon, icon_size, push_token, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      m.name, m.type, JSON.stringify(m.config ?? {}), m.interval, m.retries, m.retryInterval,
      m.timeout, m.resendInterval, m.parentMode, m.active ? 1 : 0, m.description ?? '',
      m.icon ?? '', m.iconSize ?? 100, pushToken, Date.now()
    );
    return Number(res.lastInsertRowid);
  }

  updateMonitor(id, m) {
    const sets = [];
    const vals = [];
    for (const [key, col] of Object.entries(MONITOR_FIELDS)) {
      if (m[key] === undefined) continue;
      sets.push(`${col} = ?`);
      vals.push(typeof m[key] === 'boolean' ? (m[key] ? 1 : 0) : m[key]);
    }
    if (m.config !== undefined) {
      sets.push('config = ?');
      vals.push(JSON.stringify(m.config));
    }
    if (m.type === 'push') {
      // keep an existing token; mint one if the type just changed to push
      sets.push("push_token = COALESCE(push_token, ?)");
      vals.push(crypto.randomBytes(12).toString('hex'));
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE monitors SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }

  setPushToken(id, token) {
    this.q('UPDATE monitors SET push_token = ? WHERE id = ?').run(token, id);
  }

  deleteMonitor(id) {
    this.q('DELETE FROM monitors WHERE id = ?').run(id);
  }

  // ---- collected data (SNMP) --------------------------------------------

  setMonitorData(id, data, now) {
    this.q('INSERT INTO monitor_data (monitor_id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(monitor_id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data')
      .run(id, now, JSON.stringify(data));
  }

  // { at, data } or null.
  getMonitorData(id) {
    const row = this.q('SELECT updated_at, data FROM monitor_data WHERE monitor_id = ?').get(id);
    return row ? { at: row.updated_at, data: JSON.parse(row.data) } : null;
  }

  clearMonitorData(id) {
    this.q('DELETE FROM monitor_data WHERE monitor_id = ?').run(id);
  }

  // ---- resource history ---------------------------------------------------

  addResources(id, time, values, span = 60000) {
    this.q('INSERT INTO resource_history (monitor_id, time, span, data) VALUES (?, ?, ?, ?)').run(id, time, span, JSON.stringify(values));
  }

  // One resource (`key`, its label) of one monitor from `from` to `to`,
  // averaged per `bucket` ms: [{ time (the bucket's middle), value, min, max,
  // span (the longest a row in it stood for, at least the bucket) }]. A value
  // is a number, or [avg, min, max, n] once thinned.
  resourceHistory(id, key, from, to, bucket) {
    // % works in integers (a bound number may arrive as a REAL, and / wouldn't)
    return this.q(`SELECT r.time - (r.time % ?) + ? AS time,
        round(sum(CASE j.type WHEN 'array' THEN json_extract(j.value, '$[0]') * json_extract(j.value, '$[3]') ELSE j.value END)
          / sum(CASE j.type WHEN 'array' THEN json_extract(j.value, '$[3]') ELSE 1 END), 1) AS value,
        round(min(CASE j.type WHEN 'array' THEN json_extract(j.value, '$[1]') ELSE j.value END), 1) AS min,
        round(max(CASE j.type WHEN 'array' THEN json_extract(j.value, '$[2]') ELSE j.value END), 1) AS max,
        max(max(r.span), ?) AS span
      FROM resource_history r, json_each(r.data) j
      WHERE r.monitor_id = ? AND r.time >= ? AND r.time <= ? AND j.key = ?
      GROUP BY r.time - (r.time % ?) ORDER BY 1`).all(bucket, Math.floor(bucket / 2), bucket, id, from, to, key, bucket);
  }

  // Rows from `from` to `to` standing for less than `span` (to thin them).
  resourceRowsFiner(from, to, span) {
    return this.q('SELECT rowid AS rowid, monitor_id AS monitorId, time, span, data FROM resource_history WHERE time >= ? AND time < ? AND span < ?').all(from, to, span);
  }

  // Replace rows (`rowids`) with merged ones ({ monitorId, time, span, data }).
  replaceResourceRows(rowids, rows) {
    this.tx(() => {
      const del = this.q('DELETE FROM resource_history WHERE rowid = ?');
      for (const id of rowids) del.run(id);
      for (const r of rows) this.addResources(r.monitorId, r.time, r.data, r.span);
    });
  }

  // For the storage estimate: the newest rows' average size, labels per row,
  // and the newest heartbeats' message length.
  historySample() {
    const res = this.q(`SELECT avg(length(data)) AS bytes, avg((SELECT count(*) FROM json_each(data))) AS labels
      FROM (SELECT data FROM resource_history WHERE data NOT LIKE '%[%' ORDER BY rowid DESC LIMIT 500)`).get();
    const beats = this.q('SELECT avg(length(msg)) AS bytes FROM (SELECT msg FROM heartbeats ORDER BY id DESC LIMIT 500)').get();
    const { page_count: pages } = this.q('PRAGMA page_count').get();
    const { page_size: size } = this.q('PRAGMA page_size').get();
    return { resourceBytes: res.bytes, resourceLabels: res.labels, beatMsgBytes: beats.bytes, dbBytes: pages * size };
  }

  pruneResources(before, limit = -1) {
    return this.q('DELETE FROM resource_history WHERE rowid IN (SELECT rowid FROM resource_history WHERE time < ? LIMIT ?)').run(before, limit).changes;
  }

  // ---- hierarchy edges ----------------------------------------------------

  // ---- MIB library ------------------------------------------------------

  listMibs() {
    return this.q('SELECT name, filename, text, added_at AS addedAt FROM mibs ORDER BY name').all();
  }

  putMib({ name, filename, text }, now = Date.now()) {
    this.q('INSERT INTO mibs (name, filename, text, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET filename = excluded.filename, text = excluded.text, added_at = excluded.added_at')
      .run(name, filename, text, now);
  }

  deleteMib(name) {
    return this.q('DELETE FROM mibs WHERE name = ?').run(name).changes > 0;
  }

  listEdges() {
    return this.q('SELECT parent_id AS parentId, child_id AS childId FROM monitor_edges').all()
      .map((e) => ({ parentId: e.parentId, childId: e.childId }));
  }

  addEdge(parentId, childId) {
    this.q('INSERT OR IGNORE INTO monitor_edges (parent_id, child_id) VALUES (?, ?)').run(parentId, childId);
  }

  removeEdge(parentId, childId) {
    this.q('DELETE FROM monitor_edges WHERE parent_id = ? AND child_id = ?').run(parentId, childId);
  }

  setParents(id, parentIds) {
    this.q('DELETE FROM monitor_edges WHERE child_id = ?').run(id);
    for (const p of parentIds) this.addEdge(p, id);
  }

  setChildren(id, childIds) {
    this.q('DELETE FROM monitor_edges WHERE parent_id = ?').run(id);
    for (const c of childIds) this.addEdge(id, c);
  }

  // ---- icons --------------------------------------------------------------

  listIconMeta() {
    return this.q(
      `SELECT monitor_id AS monitorId, source, data IS NOT NULL AS hasData,
              updated_at AS updatedAt, checked_at AS checkedAt FROM icons`
    ).all().map((r) => ({ ...r, hasData: Boolean(r.hasData) }));
  }

  getIcon(monitorId) {
    return this.q('SELECT mime, data FROM icons WHERE monitor_id = ? AND data IS NOT NULL').get(monitorId) ?? null;
  }

  setIcon(monitorId, i) {
    this.q(
      `INSERT INTO icons (monitor_id, source, mime, data, error, updated_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(monitor_id) DO UPDATE SET source = excluded.source, mime = excluded.mime, data = excluded.data,
         error = excluded.error, updated_at = excluded.updated_at, checked_at = excluded.checked_at`
    ).run(monitorId, i.source, i.mime ?? null, i.data ?? null, i.error ?? '', i.updatedAt, i.checkedAt);
  }

  markIconChecked(monitorId, checkedAt, error) {
    this.q('UPDATE icons SET checked_at = ?, error = ? WHERE monitor_id = ?').run(checkedAt, error ?? '', monitorId);
  }

  deleteIcon(monitorId) {
    this.q('DELETE FROM icons WHERE monitor_id = ?').run(monitorId);
  }

  // ---- tags ---------------------------------------------------------------

  listTags() {
    return this.q(`SELECT ${TAG_COLS} FROM tags ORDER BY position, name COLLATE NOCASE`).all().map((t) => ({ ...t }));
  }

  getTag(id) {
    const t = this.q(`SELECT ${TAG_COLS} FROM tags WHERE id = ?`).get(id);
    return t ? { ...t } : null;
  }

  findTagByName(name) {
    const t = this.q(`SELECT ${TAG_COLS} FROM tags WHERE name = ? COLLATE NOCASE`).get(name);
    return t ? { ...t } : null;
  }

  createTag(t) {
    return Number(this.q(`INSERT INTO tags (name, color, icon, position)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM tags))`).run(t.name, t.color, t.icon ?? '').lastInsertRowid);
  }

  // Tags in `ids` come first, in that order; any others keep theirs after them.
  orderTags(ids) {
    const rest = this.listTags().map((t) => t.id).filter((id) => !ids.includes(id));
    [...ids, ...rest].forEach((id, i) => this.q('UPDATE tags SET position = ? WHERE id = ?').run(i + 1, id));
  }

  // An uploaded image is dropped once the icon is no longer 'upload'.
  updateTag(id, t) {
    this.q(`UPDATE tags SET name = ?, color = ?, icon = ?,
            icon_mime = CASE WHEN ? = 'upload' THEN icon_mime END,
            icon_data = CASE WHEN ? = 'upload' THEN icon_data END
            WHERE id = ?`).run(t.name, t.color, t.icon ?? '', t.icon ?? '', t.icon ?? '', id);
  }

  setTagIcon(id, { mime, data }, now = Date.now()) {
    this.q('UPDATE tags SET icon_mime = ?, icon_data = ?, icon_updated_at = ? WHERE id = ?').run(mime, data, now, id);
  }

  getTagIcon(id) {
    return this.q('SELECT icon_mime AS mime, icon_data AS data FROM tags WHERE id = ? AND icon_data IS NOT NULL').get(id) ?? null;
  }

  deleteTag(id) {
    this.q('DELETE FROM tags WHERE id = ?').run(id);
  }

  // monitor id -> [tag ids], in tag order
  monitorTagMap() {
    const out = new Map();
    const rows = this.q(
      `SELECT mt.monitor_id AS monitorId, mt.tag_id AS tagId FROM monitor_tags mt
       JOIN tags t ON t.id = mt.tag_id ORDER BY t.position, t.name COLLATE NOCASE`
    ).all();
    for (const r of rows) {
      if (!out.has(r.monitorId)) out.set(r.monitorId, []);
      out.get(r.monitorId).push(r.tagId);
    }
    return out;
  }

  monitorTagIds(monitorId) {
    return this.q('SELECT tag_id AS id FROM monitor_tags WHERE monitor_id = ?').all(monitorId).map((r) => r.id);
  }

  setMonitorTags(monitorId, tagIds) {
    this.q('DELETE FROM monitor_tags WHERE monitor_id = ?').run(monitorId);
    for (const t of tagIds) this.tagMonitor(monitorId, t);
  }

  tagMonitor(monitorId, tagId) {
    return this.q('INSERT OR IGNORE INTO monitor_tags (monitor_id, tag_id) VALUES (?, ?)').run(monitorId, tagId).changes;
  }

  untagMonitor(monitorId, tagId) {
    return this.q('DELETE FROM monitor_tags WHERE monitor_id = ? AND tag_id = ?').run(monitorId, tagId).changes;
  }

  // ---- heartbeats ---------------------------------------------------------

  addHeartbeat(hb) {
    const res = this.q(
      'INSERT INTO heartbeats (monitor_id, status, time, ping, msg, important) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(hb.monitorId, hb.status, hb.time, hb.ping ?? null, hb.msg ?? '', hb.important ? 1 : 0);
    return Number(res.lastInsertRowid);
  }

  recentHeartbeats(monitorId, limit) {
    return this.q(
      'SELECT status, time, ping, msg FROM heartbeats WHERE monitor_id = ? AND status != 3 ORDER BY time DESC, id DESC LIMIT ?'
    ).all(monitorId, limit).reverse();
  }

  heartbeatsSince(monitorId, since) {
    return this.q(
      'SELECT status, time, ping, msg FROM heartbeats WHERE monitor_id = ? AND time >= ? AND status != 3 ORDER BY time'
    ).all(monitorId, since);
  }

  heartbeatsBetween(monitorId, from, to) {
    return this.q(
      'SELECT status, time, ping, msg FROM heartbeats WHERE monitor_id = ? AND time >= ? AND time <= ? AND status != 3 ORDER BY time'
    ).all(monitorId, from, to);
  }

  // When each monitor's current state began, as far as the log says: its
  // last status change (an important beat) and its last pause (status 3).
  // Status changes are few, so this walks heartbeats_important.
  lastChanges(monitorId = null) {
    const one = monitorId == null ? '' : 'AND monitor_id = ?';
    const args = monitorId == null ? [] : [monitorId];
    const changed = this.q(`SELECT monitor_id AS id, status, MAX(time) AS time FROM heartbeats WHERE important = 1 AND status != 3 ${one} GROUP BY monitor_id`).all(...args);
    const paused = this.q(`SELECT monitor_id AS id, MAX(time) AS time FROM heartbeats WHERE important = 1 AND status = 3 ${one} GROUP BY monitor_id`).all(...args);
    return { changed, paused };
  }

  importantHeartbeats(monitorId, limit) {
    return this.q(
      `SELECT status, time, ping, msg FROM heartbeats
       WHERE monitor_id = ? AND important = 1 ORDER BY time DESC LIMIT ?`
    ).all(monitorId, limit);
  }

  recentEvents(limit) {
    return this.q(
      `SELECT h.monitor_id AS monitorId, m.name, h.status, h.time, h.msg
       FROM heartbeats h JOIN monitors m ON m.id = h.monitor_id
       WHERE h.important = 1 ORDER BY h.time DESC LIMIT ?`
    ).all(limit);
  }

  // The same for some monitors (Flows' tag filter). Status changes are few,
  // so walking them newest first (heartbeats_important) stays cheap.
  recentEventsFor(ids, limit) {
    return this.q(
      `SELECT h.monitor_id AS monitorId, m.name, h.status, h.time, h.msg
       FROM heartbeats h JOIN monitors m ON m.id = h.monitor_id
       WHERE h.important = 1 AND h.monitor_id IN (SELECT value FROM json_each(?)) ORDER BY h.time DESC LIMIT ?`
    ).all(JSON.stringify(ids), limit);
  }

  // Up/down beats and summed response times per monitor and hour since
  // `since`: the engine loads them once and keeps the 24h uptime in memory
  // (aggregating every monitor's beats each time took seconds).
  uptimeHours(since, monitorId = null) {
    const cols = `monitor_id AS id, time / 3600000 AS hour, SUM(status = 1) AS up, SUM(status = 0) AS down,
                  SUM(CASE WHEN status = 1 THEN ping END) AS pingSum, COUNT(CASE WHEN status = 1 THEN ping END) AS pingN`;
    return monitorId == null
      ? this.q(`SELECT ${cols} FROM heartbeats WHERE time >= ? GROUP BY monitor_id, hour ORDER BY monitor_id, hour`).all(since)
      : this.q(`SELECT ${cols} FROM heartbeats WHERE monitor_id = ? AND time >= ? GROUP BY hour ORDER BY hour`).all(monitorId, since);
  }

  // One monitor's uptime and average response over the last day, week and
  // 30 days, in one pass over its own beats. Pending and blocked beats are
  // neither up nor down.
  monitorUptime(monitorId, now) {
    const r = this.q(
      `SELECT SUM(time >= ?2 AND status = 1) AS dUp, SUM(time >= ?2 AND status = 0) AS dDown,
              AVG(CASE WHEN time >= ?2 AND status = 1 THEN ping END) AS dPing,
              SUM(time >= ?3 AND status = 1) AS wUp, SUM(time >= ?3 AND status = 0) AS wDown,
              AVG(CASE WHEN time >= ?3 AND status = 1 THEN ping END) AS wPing,
              SUM(status = 1) AS mUp, SUM(status = 0) AS mDown, AVG(CASE WHEN status = 1 THEN ping END) AS mPing
       FROM heartbeats WHERE monitor_id = ?1 AND time >= ?4`
    ).get(monitorId, now - 86400000, now - 7 * 86400000, now - 30 * 86400000);
    const pick = (up, down, avgPing) => ({ uptime: up + down ? up / (up + down) : null, avgPing: avgPing ?? null });
    return { day: pick(r.dUp ?? 0, r.dDown ?? 0, r.dPing), week: pick(r.wUp ?? 0, r.wDown ?? 0, r.wPing), month: pick(r.mUp ?? 0, r.mDown ?? 0, r.mPing) };
  }

  // At most `limit` at a time, so the engine can let other work run between
  // batches (one big DELETE held the server up for seconds).
  pruneHeartbeats(before, limit = -1) {
    return this.q('DELETE FROM heartbeats WHERE id IN (SELECT id FROM heartbeats WHERE time < ? LIMIT ?)').run(before, limit).changes;
  }

  // ---- notifications ------------------------------------------------------

  listNotifications() {
    return this.q('SELECT * FROM notifications ORDER BY name COLLATE NOCASE').all().map(rowToNotification);
  }

  getNotification(id) {
    const r = this.q('SELECT * FROM notifications WHERE id = ?').get(id);
    return r ? rowToNotification(r) : null;
  }

  createNotification(n) {
    const res = this.q(
      'INSERT INTO notifications (name, type, config, active) VALUES (?, ?, ?, ?)'
    ).run(n.name, n.type, JSON.stringify(n.config ?? {}), n.active === false ? 0 : 1);
    return Number(res.lastInsertRowid);
  }

  updateNotification(id, n) {
    this.q(
      'UPDATE notifications SET name = ?, type = ?, config = ?, active = ? WHERE id = ?'
    ).run(n.name, n.type, JSON.stringify(n.config ?? {}), n.active === false ? 0 : 1, id);
  }

  deleteNotification(id) {
    this.q('DELETE FROM notifications WHERE id = ?').run(id);
  }

  // ---- notification rules and problems -------------------------------------

  listRules() {
    return this.q('SELECT * FROM notification_rules ORDER BY id').all().map(rowToRule);
  }

  getRule(id) {
    const r = this.q('SELECT * FROM notification_rules WHERE id = ?').get(id);
    return r ? rowToRule(r) : null;
  }

  #ruleValues(r) {
    return [JSON.stringify(r.channelIds ?? []), JSON.stringify(r.problemIds ?? []), JSON.stringify(r.tagIds ?? []),
      r.tagMatch === 'all' ? 'all' : 'any', r.tagExpr ?? '', r.downstream === false ? 0 : 1, r.minSeverity ?? ''];
  }

  createRule(r) {
    return Number(this.q(
      'INSERT INTO notification_rules (channel_ids, problem_ids, tag_ids, tag_match, tag_expr, downstream, min_severity) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(...this.#ruleValues(r)).lastInsertRowid);
  }

  updateRule(id, r) {
    this.q(
      'UPDATE notification_rules SET channel_ids = ?, problem_ids = ?, tag_ids = ?, tag_match = ?, tag_expr = ?, downstream = ?, min_severity = ? WHERE id = ?'
    ).run(...this.#ruleValues(r), id);
  }

  deleteRule(id) {
    return this.q('DELETE FROM notification_rules WHERE id = ?').run(id).changes > 0;
  }

  listProblems() {
    return this.q('SELECT * FROM problems ORDER BY id').all().map(rowToProblem);
  }

  getProblem(id) {
    const r = this.q('SELECT * FROM problems WHERE id = ?').get(id);
    return r ? rowToProblem(r) : null;
  }

  createProblem(p) {
    return Number(this.q('INSERT INTO problems (kind, name, severity, config) VALUES (?, ?, ?, ?)')
      .run(p.kind, p.name, p.severity ?? 'warning', JSON.stringify(p.config ?? {})).lastInsertRowid);
  }

  updateProblem(id, p) {
    this.q('UPDATE problems SET name = ?, severity = ?, config = ? WHERE id = ?').run(p.name, p.severity ?? 'warning', JSON.stringify(p.config ?? {}), id);
  }

  deleteProblem(id) {
    return this.q("DELETE FROM problems WHERE id = ? AND kind != 'down'").run(id).changes > 0;
  }

  // Value problems' state per monitor: [{ problemId, monitorId, state, since, value }].
  listProblemState() {
    return this.q('SELECT * FROM problem_state').all()
      .map((r) => ({ problemId: r.problem_id, monitorId: r.monitor_id, state: r.state, since: r.since, value: r.value }));
  }

  setProblemState(s) {
    this.q(`INSERT INTO problem_state (problem_id, monitor_id, state, since, value) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (problem_id, monitor_id) DO UPDATE SET state = excluded.state, since = excluded.since, value = excluded.value`)
      .run(s.problemId, s.monitorId, s.state, s.since, s.value ?? '');
  }

  deleteProblemState(problemId, monitorId) {
    this.q('DELETE FROM problem_state WHERE problem_id = ? AND monitor_id = ?').run(problemId, monitorId);
  }

  // ---- alert log ----------------------------------------------------------

  logAlert(a) {
    return this.q(
      'INSERT INTO alerts (time, monitor_id, kind, title, message, affected, delivered, problem_id, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(a.time, a.monitorId, a.kind, a.title, a.message, JSON.stringify(a.affected ?? []), JSON.stringify(a.delivered ?? []), a.problemId ?? null, a.severity ?? null).lastInsertRowid;
  }

  setAlertDelivered(id, delivered) {
    this.q('UPDATE alerts SET delivered = ? WHERE id = ?').run(JSON.stringify(delivered ?? []), id);
  }

  listAlerts(limit) {
    return this.q('SELECT * FROM alerts ORDER BY time DESC, id DESC LIMIT ?').all(limit).map((r) => ({
      id: r.id,
      time: r.time,
      monitorId: r.monitor_id,
      kind: r.kind,
      title: r.title,
      message: r.message,
      affected: JSON.parse(r.affected),
      delivered: JSON.parse(r.delivered),
      problemId: r.problem_id,
      severity: r.severity,
    }));
  }

  // The alerts a monitor's resolved alert would answer: those of kind
  // `opened` since its last `closed` one (for a value problem, of that
  // problem only). { since: when the first went out, channelIds: every
  // channel they went to }, or null when there are none (the last one was
  // `closed`, or the log has none).
  openEpisode(monitorId, { opened = 'down', closed = 'up', problemId = null } = {}) {
    const rows = this.q(`SELECT time, kind, delivered FROM alerts
      WHERE monitor_id = ? AND kind IN (?, ?) AND (? IS NULL OR problem_id = ?)
      ORDER BY time DESC, id DESC LIMIT 500`).all(monitorId, opened, closed, problemId, problemId);
    let since = null;
    const channelIds = new Set();
    for (const r of rows) {
      if (r.kind === closed) break;
      since = r.time;
      for (const d of JSON.parse(r.delivered)) if (d.id != null) channelIds.add(d.id);
    }
    return since == null ? null : { since, channelIds };
  }

  pruneAlerts(before) {
    this.q('DELETE FROM alerts WHERE time < ?').run(before);
  }

  // ---- settings -----------------------------------------------------------

  // ---- the Actions log -----------------------------------------------------

  addAction(a) {
    return Number(this.q('INSERT INTO actions (at, actor, kind, summary, count, changes, undoes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(a.at, a.actor ?? null, a.kind, a.summary, a.changes.length, JSON.stringify(a.changes), a.undoes ?? null).lastInsertRowid);
  }

  // Newest first, without the changes; `before` (an id) pages back.
  listActions({ before = null, limit = 50 } = {}) {
    const cols = `SELECT a.id, a.at, a.actor, a.kind, a.summary, a.count, a.undoes, a.undone_by, u.at AS undone_at, u.actor AS undone_actor
      FROM actions a LEFT JOIN actions u ON u.id = a.undone_by`;
    const rows = before == null
      ? this.q(`${cols} ORDER BY a.id DESC LIMIT ?`).all(limit)
      : this.q(`${cols} WHERE a.id < ? ORDER BY a.id DESC LIMIT ?`).all(before, limit);
    return rows.map((r) => ({
      id: r.id, at: r.at, actor: r.actor, kind: r.kind, summary: r.summary, count: r.count, undoes: r.undoes,
      undone: r.undone_by == null ? null : { id: r.undone_by, at: r.undone_at, actor: r.undone_actor },
    }));
  }

  getAction(id) {
    const r = this.q('SELECT * FROM actions WHERE id = ?').get(id);
    return r ? { id: r.id, at: r.at, actor: r.actor, kind: r.kind, summary: r.summary, count: r.count, changes: JSON.parse(r.changes), undoes: r.undoes, undoneBy: r.undone_by } : null;
  }

  setActionUndone(id, undoneBy) {
    this.q('UPDATE actions SET undone_by = ? WHERE id = ?').run(undoneBy, id);
  }

  pruneActions(before) {
    this.q('DELETE FROM actions WHERE at < ?').run(before);
  }

  // Putting back what an undo recreates, under the ids it had.
  restoreMonitor(id, m) {
    this.q(
      `INSERT INTO monitors (id, name, type, config, interval, retries, retry_interval, timeout,
         resend_interval, parent_mode, active, description, icon, icon_size, push_token, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, m.name, m.type, JSON.stringify(m.config ?? {}), m.interval, m.retries, m.retryInterval,
      m.timeout, m.resendInterval, m.parentMode, m.active ? 1 : 0, m.description ?? '',
      m.icon ?? '', m.iconSize ?? 100, m.pushToken ?? null, m.createdAt ?? Date.now()
    );
  }

  restoreTag(id, t) {
    this.q('INSERT INTO tags (id, name, color, icon, position, icon_updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, t.name, t.color, t.icon ?? '', t.position ?? 0, t.iconV ?? 0);
  }

  // [{id, position}], for the Actions log (listTags doesn't send positions).
  tagPositions() {
    return new Map(this.q('SELECT id, position FROM tags').all().map((r) => [r.id, r.position]));
  }

  setTagPosition(id, position) {
    this.q('UPDATE tags SET position = ? WHERE id = ?').run(position, id);
  }

  restoreRule(id, r) {
    this.q('INSERT INTO notification_rules (id, channel_ids, problem_ids, tag_ids, tag_match, tag_expr, downstream, min_severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ...this.#ruleValues(r));
  }

  restoreProblem(id, p) {
    this.q('INSERT INTO problems (id, kind, name, severity, config) VALUES (?, ?, ?, ?, ?)')
      .run(id, p.kind, p.name, p.severity ?? 'warning', JSON.stringify(p.config ?? {}));
  }

  restoreNotification(id, n) {
    this.q('INSERT INTO notifications (id, name, type, config, active) VALUES (?, ?, ?, ?, ?)')
      .run(id, n.name, n.type, JSON.stringify(n.config ?? {}), n.active === false ? 0 : 1);
  }

  // ---- users and sessions

  listUsers() {
    return this.q(`SELECT ${USER_COLS} FROM users ORDER BY username COLLATE NOCASE`).all().map(rowToUser);
  }

  getUser(id) {
    const r = this.q(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(id);
    return r ? rowToUser(r) : null;
  }

  findUser(username) {
    const r = this.q(`SELECT ${USER_COLS} FROM users WHERE username = ? COLLATE NOCASE`).get(String(username));
    return r ? rowToUser(r) : null;
  }

  // `provider`: 'oidc' or 'google'
  findUserBySub(sub, provider = 'oidc') {
    const r = this.q(`SELECT ${USER_COLS} FROM users WHERE ${SUB_COL[provider] ?? 'oidc_sub'} = ?`).get(sub);
    return r ? rowToUser(r) : null;
  }

  // The accounts with this email address, or with it as their username.
  findUsersByEmail(email) {
    return this.q(`SELECT ${USER_COLS} FROM users WHERE (email = ?1 COLLATE NOCASE AND email != '') OR (username = ?1 COLLATE NOCASE AND username LIKE '%_@_%')`)
      .all(String(email)).map(rowToUser);
  }

  countUsers() {
    return this.q('SELECT COUNT(*) AS n FROM users').get().n;
  }

  createUser(u) {
    return Number(this.q(`INSERT INTO users (username, name, email, role, password, oidc_sub, oidc_name, google_sub, google_name, scope, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      u.username, u.name ?? '', u.email ?? '', u.role === 'admin' ? 'admin' : 'viewer', u.passwordHash ?? null,
      u.oidcSub ?? null, u.oidcName ?? '', u.googleSub ?? null, u.googleName ?? '', JSON.stringify(u.scope ?? {}), u.active === false ? 0 : 1, Date.now(),
    ).lastInsertRowid);
  }

  // Only the fields given change.
  updateUser(id, u) {
    const cols = { username: 'username', name: 'name', email: 'email', role: 'role', passwordHash: 'password', oidcSub: 'oidc_sub', oidcName: 'oidc_name', googleSub: 'google_sub', googleName: 'google_name', scope: 'scope', active: 'active', lastLogin: 'last_login' };
    for (const [k, col] of Object.entries(cols)) {
      if (u[k] === undefined) continue;
      const v = k === 'scope' ? JSON.stringify(u[k]) : k === 'active' ? (u[k] ? 1 : 0) : u[k];
      this.q(`UPDATE users SET ${col} = ? WHERE id = ?`).run(v, id);
    }
  }

  deleteUser(id) {
    return this.q('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  }

  // ---- Web push devices ----

  listPushDevices(userId = null) {
    const rows = userId == null
      ? this.q('SELECT * FROM push_devices ORDER BY id').all()
      : this.q('SELECT * FROM push_devices WHERE user_id = ? ORDER BY id').all(userId);
    return rows.map(rowToPushDevice);
  }

  getPushDevice(id) {
    const r = this.q('SELECT * FROM push_devices WHERE id = ?').get(id);
    return r ? rowToPushDevice(r) : null;
  }

  findPushDevice(endpoint) {
    const r = this.q('SELECT * FROM push_devices WHERE endpoint = ?').get(String(endpoint));
    return r ? rowToPushDevice(r) : null;
  }

  createPushDevice(d) {
    return Number(this.q(`INSERT INTO push_devices (user_id, endpoint, p256dh, auth, origin, name, channel_ids, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(d.userId, d.endpoint, d.p256dh, d.auth, d.origin ?? '', d.name ?? '', JSON.stringify(d.channelIds ?? []), Date.now()).lastInsertRowid);
  }

  // Only the fields given change.
  updatePushDevice(id, d) {
    const cols = { userId: 'user_id', p256dh: 'p256dh', auth: 'auth', origin: 'origin', name: 'name', channelIds: 'channel_ids', lastOk: 'last_ok', lastError: 'last_error' };
    for (const [k, col] of Object.entries(cols)) {
      if (d[k] === undefined) continue;
      this.q(`UPDATE push_devices SET ${col} = ? WHERE id = ?`).run(k === 'channelIds' ? JSON.stringify(d[k]) : d[k], id);
    }
  }

  deletePushDevice(id) {
    return this.q('DELETE FROM push_devices WHERE id = ?').run(id).changes > 0;
  }

  createSession(tokenHash, userId, ttl) {
    const now = Date.now();
    this.q('INSERT INTO sessions (token, user_id, created_at, seen_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(tokenHash, userId, now, now, now + ttl);
    this.q('DELETE FROM sessions WHERE expires_at < ?').run(now);
  }

  getSession(tokenHash) {
    const r = this.q('SELECT user_id, seen_at, expires_at FROM sessions WHERE token = ?').get(tokenHash);
    return r ? { userId: r.user_id, seenAt: r.seen_at, expiresAt: r.expires_at } : null;
  }

  touchSession(tokenHash, expiresAt) {
    this.q('UPDATE sessions SET seen_at = ?, expires_at = ? WHERE token = ?').run(Date.now(), expiresAt, tokenHash);
  }

  deleteSession(tokenHash) {
    this.q('DELETE FROM sessions WHERE token = ?').run(tokenHash);
  }

  // All of a user's sessions, or all but one (`keep`, a token hash).
  deleteUserSessions(userId, keep = null) {
    this.q('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, keep ?? '');
  }

  // A setting outside DEFAULT_SETTINGS (the SSO configuration).
  getSetting(key, def = null) {
    const r = this.q('SELECT value FROM settings WHERE key = ?').get(key);
    return r ? JSON.parse(r.value) : def;
  }

  setSetting(key, value) {
    this.q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  getSettings() {
    const out = { ...DEFAULT_SETTINGS };
    for (const r of this.q('SELECT key, value FROM settings').all()) if (r.key in DEFAULT_SETTINGS) out[r.key] = JSON.parse(r.value);
    return out;
  }

  setSettings(values) {
    for (const [k, v] of Object.entries(values)) {
      if (!(k in DEFAULT_SETTINGS)) continue;
      this.q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(k, JSON.stringify(v));
    }
  }
}
