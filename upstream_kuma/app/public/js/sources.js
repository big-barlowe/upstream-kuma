// Settings → Sources: where monitoring comes from. Local (this Upstream
// Kuma's own checks) is always first; Home Assistant instances and Zabbix
// servers are added here, each drawn with its mark (blobMark() in icons.js).
// Under the list, one picker adds monitors from any of them: Home Assistant
// entities or Zabbix hosts.
import { h, api, fill, toast, confirmDialog } from './util.js';
import { blobMark } from './icons.js';
import { zabbixServerForm, zabbixHostPicker, downText } from './zabbix.js';
import { haEntityPicker } from './homeassistant.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const KIND_LABEL = { homeassistant: 'Home Assistant', zabbix: 'Zabbix' };

export function renderSources(box, { state, navigate }) {
  const listBox = h('div');
  const pickBox = h('div');
  fill(box, h('div', { class: 'stack' },
    h('div', { class: 'page-head' }, h('h1', null, 'Sources'),
      h('p', { class: 'muted' }, 'Where monitoring comes from. Local is this Upstream Kuma, checking monitors itself. Other sources keep doing their own checking: Upstream Kuma reads what they find, places it in your hierarchy and sends one alert for the root cause.')),
    listBox,
    pickBox));

  let data = null;
  // what's open: 'ha:<id>' or 'zabbix:<id>' (editing), 'new:homeassistant', 'new:zabbix', or null
  let editing = null;
  let adding = false; // the "Add a source" choice is open
  const tests = new Map(); // Home Assistant id → { version, name } | { error }
  // the picker: which source ('homeassistant:<id>' / 'zabbix:<id>') and its body
  let pickFrom = null;
  let picker = null;

  const haServers = () => data?.homeassistant.servers ?? [];
  const zabbixServers = () => data?.zabbix.servers ?? [];

  async function load() {
    try {
      data = await api('sources');
    } catch (err) {
      fill(listBox, h('p', { class: 'muted' }, err.message));
      return;
    }
    paint();
    paintPicker();
    for (const s of haServers()) if (!tests.has(s.id)) testHa(s.id);
  }

  async function testHa(id) {
    tests.delete(id);
    paint();
    try {
      tests.set(id, await api('homeassistant/test', { method: 'POST', body: { id } }));
    } catch (err) {
      tests.set(id, { error: err.message });
    }
    paint();
  }

  const open = (what) => () => {
    editing = what;
    adding = false;
    paint();
  };
  const close = () => {
    editing = null;
    paint();
  };
  const button = (label, onclick, cls = 'btn small') => h('button', { type: 'button', class: cls, onclick }, label);

  // One source: its mark, name and what it is, a few facts, its buttons.
  const row = ({ kind, name, what, lines, actions, badge, badgeTitle }) => h('div', { class: `source-row source-${kind}` },
    blobMark(kind, 40),
    h('div', { class: 'source-main' },
      // the kind beside the name, unless the name already says it ("Zabbix", "Home Assistant")
      h('div', { class: 'source-name' }, h('strong', null, name), name.trim().toLowerCase() === what.toLowerCase() ? null : h('span', { class: 'muted small' }, what), badge ? h('span', { class: 'source-badge', title: badgeTitle }, badge) : null),
      lines.filter(Boolean).map((l) => h('div', { class: 'muted small' }, l))),
    actions?.filter(Boolean).length ? h('div', { class: 'source-actions' }, actions) : null);

  // Forgetting a source: the same word for every kind.
  const disconnect = (name, text, path, after) => () => confirmDialog(`Disconnect ${name}?`, text, 'Disconnect', async () => {
    try {
      after(await api(path, { method: 'DELETE' }));
      paint();
      paintPicker();
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  });

  function localRow() {
    return row({
      kind: 'local',
      name: 'Local',
      what: 'This Upstream Kuma',
      badge: 'Default',
      lines: [`Version ${data.local.version} · ${plural(data.local.monitors, 'monitor')} checked here`],
    });
  }

  function haRow(s, i) {
    if (editing === `ha:${s.id}`) return haForm(s);
    const t = tests.get(s.id);
    const where = s.via === 'addon' ? 'Through the Supervisor: this add-on runs in it'
      : s.via === 'env' ? h('span', null, h('span', { class: 'mono' }, s.url), ' (from HA_URL and HA_TOKEN)')
        : h('span', { class: 'mono' }, s.url);
    const status = !t ? 'Connecting…'
      : t.error ? h('span', { class: 'zbx-err' }, t.error)
        : h('span', { class: 'zbx-ok' }, `✓ Home Assistant ${t.version}${t.name ? ` (${t.name})` : ''}`);
    const builtIn = s.via !== 'settings';
    return row({
      kind: 'homeassistant',
      name: s.name,
      what: 'Home Assistant',
      badge: i === 0 && haServers().length > 1 ? 'First' : null,
      badgeTitle: 'Home Assistant monitors and notification channels that don’t name one use this one',
      lines: [where, status, `${plural(s.monitors, 'monitor')} · ${plural(s.channels, 'notification channel')}`],
      actions: [
        button('Test', () => testHa(s.id), 'btn small ghost'),
        builtIn ? null : button('Edit', open(`ha:${s.id}`)),
        builtIn ? null : button('Disconnect', disconnect(s.name, 'Upstream Kuma forgets its address and token. Home Assistant itself is not touched.', `homeassistant/servers/${s.id}`, (r) => {
          data.homeassistant = r;
          tests.delete(s.id);
        }), 'btn small ghost'),
      ],
    });
  }

  function haForm(s) {
    const d = { name: s?.name ?? (haServers().length ? '' : 'Home Assistant'), url: s?.url ?? '', token: '' };
    const result = h('div', { class: 'zbx-test-result' });
    const input = (key, label, help, attrs = {}) => h('div', { class: 'field' },
      h('label', { for: `ha-${key}` }, label),
      h('input', { id: `ha-${key}`, value: d[key], autocomplete: 'off', spellcheck: false, oninput: (e) => { d[key] = e.target.value; }, ...attrs }),
      h('small', null, help));
    const body = () => {
      const b = { ...d };
      if (!b.token) delete b.token;
      return b;
    };
    return h('form', {
      class: 'zbx-server-form source-form',
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const r = await api(s ? `homeassistant/servers/${s.id}` : 'homeassistant/servers', { method: s ? 'PUT' : 'POST', body: body() });
          data.homeassistant = { servers: r.servers };
          if (r.test) tests.set(r.id, r.test);
          toast(r.test ? `Connected to Home Assistant ${r.test.version}` : 'Saved', 'success');
          editing = null;
          paint();
          if (!s) pickSource(`homeassistant:${r.id}`);
          else paintPicker();
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    },
    h('div', { class: 'source-form-head' }, blobMark('homeassistant', 32), h('strong', null, s ? `Edit ${s.name}` : 'Connect Home Assistant')),
    h('div', { class: 'form-grid' },
      input('name', 'Name', 'How Upstream Kuma calls it (and CSV files name it).', { placeholder: 'Home Assistant' }),
      input('url', 'Address', 'Where Home Assistant opens, e.g. http://homeassistant.local:8123', { placeholder: 'http://homeassistant.local:8123' }),
      input('token', 'Long-lived access token', s?.hasToken ? 'Saved. Leave blank to keep it.' : 'In Home Assistant: your profile → Security → Long-lived access tokens → Create token.', { type: 'password', placeholder: s?.hasToken ? '••••••••' : '' })),
    h('p', { class: 'muted small' }, 'Used by Home Assistant monitors and Home Assistant notification channels.'),
    result,
    h('div', { class: 'form-actions' },
      button('Cancel', close, 'btn ghost'),
      h('button', {
        type: 'button',
        class: 'btn',
        onclick: async () => {
          fill(result, h('span', { class: 'muted small' }, 'Connecting…'));
          try {
            const r = await api('homeassistant/test', { method: 'POST', body: { ...body(), id: s?.id } });
            fill(result, h('span', { class: 'zbx-ok small' }, `✓ Home Assistant ${r.version}${r.name ? ` (${r.name})` : ''}`));
          } catch (err) {
            fill(result, h('span', { class: 'zbx-err small' }, err.message));
          }
        },
      }, 'Test connection'),
      h('button', { type: 'submit', class: 'btn primary' }, s ? 'Save' : 'Connect')));
  }

  function zabbixRow(s) {
    if (editing === `zabbix:${s.id}`) {
      return h('div', { class: 'source-form' }, zabbixServerForm(s, {
        onSaved: (r) => {
          data.zabbix = { ...data.zabbix, servers: r.servers };
          editing = null;
          paint();
          paintPicker();
        },
        onCancel: close,
      }));
    }
    return row({
      kind: 'zabbix',
      name: s.name,
      what: 'Zabbix',
      lines: [h('span', { class: 'mono' }, s.url), `${plural(s.monitors, 'monitor')} read from it${s.ignoreTls ? ' · certificate not checked' : ''}`, downText(s.down)],
      actions: [
        button('Edit', open(`zabbix:${s.id}`)),
        button('Disconnect', disconnect(s.name, 'Upstream Kuma forgets its address and token. Zabbix itself is not touched.', `zabbix/servers/${s.id}`, (r) => {
          data.zabbix = { ...data.zabbix, ...r };
        }), 'btn small ghost'),
      ],
    });
  }

  function newZabbix() {
    return h('div', { class: 'source-form' },
      h('div', { class: 'source-form-head' }, blobMark('zabbix', 32), h('strong', null, 'Connect a Zabbix server')),
      zabbixServerForm(null, {
        first: !zabbixServers().length,
        onSaved: (r) => {
          data.zabbix = { ...data.zabbix, servers: r.servers };
          editing = null;
          paint();
          pickSource(`zabbix:${r.id}`);
        },
        onCancel: close,
      }));
  }

  // What can be added: a Home Assistant or a Zabbix server, any number of each.
  function choices() {
    const option = (kind, label, note) => h('button', { type: 'button', class: 'source-choice', onclick: open(`new:${kind}`) },
      blobMark(kind, 36), h('span', null, h('strong', null, label), h('span', { class: 'muted small' }, note)));
    return h('div', { class: 'source-choices' },
      option('homeassistant', 'Home Assistant', 'Entities as monitors, and notifications'),
      option('zabbix', 'Zabbix server', 'Hosts Zabbix monitors'),
      button('Cancel', () => { adding = false; paint(); }, 'btn small ghost'));
  }

  function paint() {
    if (!data) return;
    fill(listBox, h('section', { class: 'card sources' },
      h('div', { class: 'card-head' }, h('h2', null, 'Sources'),
        adding || editing?.startsWith('new:') ? null : button('+ Add source', () => { adding = true; paint(); })),
      adding ? choices() : null,
      editing === 'new:homeassistant' ? haForm(null) : null,
      editing === 'new:zabbix' ? newZabbix() : null,
      localRow(),
      haServers().map(haRow),
      zabbixServers().map(zabbixRow)));
  }

  // ---- adding monitors from a source ----

  const sourceList = () => [
    ...haServers().map((s) => ({ key: `homeassistant:${s.id}`, kind: 'homeassistant', server: s })),
    ...zabbixServers().map((s) => ({ key: `zabbix:${s.id}`, kind: 'zabbix', server: s })),
  ];

  function pickSource(key) {
    pickFrom = key;
    picker = null;
    paintPicker();
  }

  function paintPicker() {
    const list = sourceList();
    if (!list.length) {
      picker = null;
      return fill(pickBox);
    }
    let src = list.find((x) => x.key === pickFrom);
    if (!src) {
      src = list[0];
      pickFrom = src.key;
      picker = null;
    }
    const body = picker?.el ?? h('div');
    if (!picker) {
      const opts = { state, navigate, server: src.server, changed: () => load() };
      picker = { el: body, ...(src.kind === 'zabbix' ? zabbixHostPicker(body, opts) : haEntityPicker(body, opts)) };
    }
    const groups = ['homeassistant', 'zabbix'].map((kind) => [kind, list.filter((x) => x.kind === kind)]).filter(([, xs]) => xs.length);
    fill(pickBox, h('section', { class: 'card form zbx-picker' },
      h('div', { class: 'card-head' },
        h('div', { class: 'picker-title' }, blobMark(src.kind, 28), h('h2', null, src.kind === 'zabbix' ? 'Add Zabbix hosts' : 'Add Home Assistant entities')),
        list.length > 1 ? h('select', { 'aria-label': 'Source', onchange: (e) => pickSource(e.target.value) },
          groups.map(([kind, xs]) => h('optgroup', { label: KIND_LABEL[kind] }, xs.map((x) => h('option', { value: x.key, selected: x.key === pickFrom }, x.server.name))))) : null,
        button('Reload', () => picker.reload(), 'btn small ghost')),
      body));
  }

  load();
}
