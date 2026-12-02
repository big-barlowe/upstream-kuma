import { api, h, toast, TYPE_LABEL, fill } from './util.js';
import { GLYPHS, iconEl, glyphPreview } from './icons.js';
import { tagPill, newTagDialog, tagIconView, colorPicker } from './tags.js';
import { matchRules } from './rules.js';
import { zabbixFields } from './zabbix.js';
import { haFields } from './homeassistant.js';

export const TYPE_FIELDS = {
  group: [],
  http: [
    { key: 'url', label: 'URL', placeholder: 'https://example.com/health', required: true },
    { key: 'method', label: 'Method', type: 'select', options: ['GET', 'HEAD', 'POST', 'PUT'], def: 'GET' },
    { key: 'acceptedCodes', label: 'Accepted status codes', placeholder: '200-299', def: '200-299' },
    { key: 'keyword', label: 'Keyword (optional)', help: 'Down unless the response body contains this text' },
    { key: 'invertKeyword', label: 'Invert keyword (down if present)', type: 'checkbox' },
    { key: 'ignoreTls', label: 'Ignore TLS/SSL errors', type: 'checkbox' },
    { key: 'headers', label: 'Headers (JSON, optional)', type: 'textarea', placeholder: '{"Authorization": "Bearer …"}' },
    { key: 'body', label: 'Request body (optional)', type: 'textarea' },
  ],
  tcp: [
    { key: 'host', label: 'Host', placeholder: '192.168.1.10', required: true },
    { key: 'port', label: 'Port', type: 'number', placeholder: '22', required: true },
  ],
  ping: [{ key: 'host', label: 'Host', placeholder: '192.168.1.1', required: true }],
  dns: [
    { key: 'hostname', label: 'Hostname', placeholder: 'example.com', required: true },
    { key: 'recordType', label: 'Record type', type: 'select', options: ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV'], def: 'A' },
    { key: 'server', label: 'Resolver (optional)', placeholder: '1.1.1.1' },
    { key: 'expected', label: 'Expected value contains (optional)', help: 'SRV records read as target:port, e.g. mc.example.net:25565. Their hostname looks like _minecraft._tcp.example.net.' },
  ],
  // the instance and entity are haFields() (homeassistant.js)
  ha_entity: [
    { key: 'expectedState', label: 'Expected state (optional)', placeholder: 'on, home', help: 'For an entity: comma separated. Blank = up unless "unavailable" or "unknown".' },
  ],
  minecraft: [
    { key: 'host', label: 'Server address', placeholder: 'mc.example.net', required: true, help: 'What you type into Minecraft. Its SRV record is followed automatically.' },
    { key: 'port', label: 'Port (optional)', type: 'number', placeholder: '25565', help: 'Leave blank to use the SRV record (or 25565 without one). Setting a port skips the SRV lookup, as it does in the game.' },
  ],
  zabbix: [
    { key: 'availability', label: 'Down when Zabbix can’t reach it (its agent, SNMP or other interfaces stop answering)', type: 'checkbox', def: true },
    {
      key: 'severity',
      label: 'Down while it has an open problem of',
      type: 'select',
      def: 'none',
      options: [
        { value: 'none', label: 'Never (problems alone don’t make it down)' },
        { value: 'disaster', label: 'Disaster' },
        { value: 'high', label: 'High or Disaster' },
        { value: 'average', label: 'Average or worse' },
        { value: 'warning', label: 'Warning or worse' },
        { value: 'information', label: 'Information or worse' },
      ],
      help: 'Lesser problems still show on its page, and problem definitions can read any of its items.',
    },
  ],
  snmp: [
    { key: 'host', label: 'Host', placeholder: '192.168.1.2', required: true },
    { key: 'port', label: 'Port (optional)', type: 'number', placeholder: '161' },
    { key: 'version', label: 'Version', type: 'select', options: ['2c', '1'], def: '2c', help: 'v2c is what almost everything speaks. v3 (user name and password) is not supported yet.' },
    { key: 'community', label: 'Community', placeholder: 'public', secret: true, help: 'The read-only community set on the device. Blank = public.' },
    { key: 'oids', label: 'Extra values (optional)', type: 'textarea', placeholder: 'Temperature = 1.3.6.1.4.1.…', help: 'One per line: a label, =, and an OID. Shown on the monitor’s page.' },
  ],
  push: [],
};

// monitor types that read from a source (Settings → Sources)
const NEEDS_SOURCE = { ha_entity: 'homeassistant', zabbix: 'zabbix' };

const TYPE_HELP = {
  group: 'A folder. It has no check of its own and never blocks what is inside it; its status is the worst of its contents.',
  http: 'Requests a URL and checks the status code, optionally a keyword in the body.',
  tcp: 'Opens a TCP connection to a host and port.',
  ping: 'Sends an ICMP ping.',
  dns: 'Resolves a DNS record.',
  ha_entity: 'Watches a Home Assistant entity’s state, or with no entity Home Assistant itself.',
  minecraft: 'Asks a Minecraft: Java Edition server for its status, the same way the multiplayer server list does, so it is only up when the server actually answers. Shows players online and the version. Bedrock servers are not supported.',
  push: 'Passive: something else calls the push URL. Down if no push arrives within the interval.',
  zabbix: 'A host your Zabbix server already monitors. Zabbix keeps checking it; this reads what Zabbix found (can it reach the host, its open problems, the latest value of each item) and shows it here, in the hierarchy and in alerts.',
  snmp: 'Asks a device for its SNMP system information (v1 or v2c). Up when it answers. Each check also collects what the device advertises: its interfaces with traffic rates, and CPU, memory and disks where it offers them. Click the monitor to see them.',
};

export function field(f, value, onChange) {
  const id = `f-${f.key}`;
  let input;
  if (f.type === 'select') {
    input = h('select', { id, onchange: (e) => onChange(e.target.value) },
      f.options.map((o) => h('option', { value: o.value ?? o, selected: (value ?? f.def) === (o.value ?? o) }, typeof o === 'string' ? o : o.label)));
  } else if (f.type === 'checkbox') {
    return h('label', { class: 'check' },
      h('input', { type: 'checkbox', id, checked: Boolean(value ?? f.def), onchange: (e) => onChange(e.target.checked) }),
      h('span', null, f.label));
  } else if (f.type === 'textarea') {
    input = h('textarea', { id, rows: 3, placeholder: f.placeholder || '', value: value ?? '', oninput: (e) => onChange(e.target.value) });
  } else {
    input = h('input', {
      id,
      type: f.type === 'number' ? 'number' : f.secret ? 'password' : 'text',
      placeholder: f.placeholder || '',
      required: f.required,
      autocomplete: 'off',
      value: value ?? f.def ?? '',
      oninput: (e) => onChange(e.target.value),
      // suggestions, and still free text (`suggest`: [{value, label}])
      list: f.suggest ? `${id}-list` : null,
    });
    if (f.suggest) input = [input, h('datalist', { id: `${id}-list` }, f.suggest.map((o) => h('option', { value: o.value, label: o.label })))];
  }
  return h('div', { class: 'field' },
    h('label', { for: id }, f.label),
    input,
    f.help ? h('small', null, f.help) : null);
}

const ICON_MODES = [['auto', 'Automatic'], ['builtin', 'Built-in'], ['emoji', 'Emoji'], ['url', 'Image URL'], ['upload', 'Upload'], ['none', 'None']];
const EMOJI = ['🌐', '📡', '🖥️', '🗄️', '💾', '🐳', '🏠', '🔒', '📷', '💡', '🎬', '🎵', '🖨️', '☁️', '⚡', '🌡️'];

function iconMode(spec) {
  if (spec === 'none' || spec === 'upload') return spec;
  const kind = spec.split(':')[0];
  return ['builtin', 'emoji', 'url'].includes(kind) && spec.includes(':') ? kind : 'auto';
}

// Uploads are shrunk to at most 128px PNG in the browser. SVGs are drawn at
// full size since they scale cleanly.
async function toIconDataUrl(file) {
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w0 = img.naturalWidth || 128;
    const h0 = img.naturalHeight || 128;
    const isSvg = file.type === 'image/svg+xml';
    const scale = isSvg ? 128 / Math.max(w0, h0) : Math.min(1, 128 / Math.max(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(src);
  }
}

// The icon picker of the monitor form, also used for tags. `modes` lists the
// choices ([key, label]); `current` is the uploaded image saved already (a
// descriptor), and autoPreview()/autoHelp() describe the 'auto' choice.
// spec() is what to save, data() a newly chosen upload as a data URL, and
// problem() says what is missing before it can be saved.
// With `size` (percent), an image icon gets a size slider and a preview of
// how it sits in a group's circle.
export function iconChooser({ id, label = 'Icon', spec = '', modes, current = null, autoPreview = () => null, autoHelp = () => '', size = null }) {
  const el = h('div', { class: 'field icon-field' });
  // Remember each mode's value so flipping between modes loses nothing.
  let mode = iconMode(spec);
  if (!modes.some(([k]) => k === mode)) mode = modes[0][0];
  const memo = { builtin: 'server', color: '', emoji: '', url: '' };
  if (['builtin', 'emoji', 'url'].includes(mode)) memo[mode] = spec.slice(mode.length + 1);
  if (mode === 'builtin') [memo.builtin, memo.color = ''] = memo.builtin.split(':');
  let upload = null;
  let sizePct = size ?? 100;

  // The image being shown, if it is one: its src.
  const imageSrc = () => {
    if (mode === 'url') return memo.url || null;
    if (mode === 'upload') return upload ?? (current?.kind === 'image' ? current.src : null);
    if (mode === 'auto') {
      const a = autoPreview();
      return a?.kind === 'image' ? a.src : null;
    }
    return null;
  };
  const preview = () => {
    if (mode === 'builtin') return iconEl({ kind: 'builtin', name: memo.builtin, color: memo.color || undefined }, 30);
    if (mode === 'emoji') return memo.emoji ? iconEl({ kind: 'emoji', value: memo.emoji }, 30) : null;
    const src = imageSrc();
    if (src) return iconEl({ kind: 'image', src, size: size == null ? undefined : sizePct / 100 }, 30);
    if (mode === 'auto') return iconEl(autoPreview(), 30);
    return null;
  };
  // A group's circle and a card's badge, as Flows draws them.
  const sizer = () => {
    const src = imageSrc();
    if (size == null || !src) return null;
    const disc = (cls) => h('span', { class: `icon-disc ${cls}`, 'aria-hidden': 'true' },
      h('img', { src, alt: '', style: { transform: `scale(${sizePct / 100})` } }));
    const discs = h('div', { class: 'icon-discs', title: 'How it looks in Flows: as a group, and on a card' }, disc('group'), disc('badge'));
    const out = h('output', { class: 'icon-size-val', for: `${id}-size` }, `${sizePct}%`);
    const set = (v) => {
      sizePct = v;
      out.textContent = `${v}%`;
      for (const img of discs.querySelectorAll('img')) img.style.transform = `scale(${v / 100})`;
      const p = el.querySelector('.icon-preview img');
      if (p) p.style.transform = `scale(${v / 100})`;
    };
    return h('div', { class: 'icon-size' },
      discs,
      h('div', { class: 'icon-size-controls' },
        h('label', { for: `${id}-size` }, 'Size'),
        h('input', { id: `${id}-size`, type: 'range', min: 50, max: 200, step: 5, value: sizePct, oninput: (e) => set(Number(e.target.value)) }),
        out,
        h('button', { type: 'button', class: 'btn small ghost', onclick: (e) => {
          set(100);
          e.target.closest('.icon-size').querySelector('input').value = 100;
        } }, 'Reset')));
  };

  const render = () => {
    const previewBox = h('div', { class: 'icon-preview', title: 'Preview' }, preview() ?? h('span', { class: 'muted' }, '—'));
    const sizerBox = h('div', null, sizer());
    const refresh = () => {
      fill(previewBox, preview() ?? h('span', { class: 'muted' }, '—'));
      fill(sizerBox, sizer());
    };
    let controls = null;
    let help = null;
    if (mode === 'auto') {
      help = autoHelp();
    } else if (mode === 'builtin') {
      controls = [h('div', { class: 'glyph-grid', role: 'listbox', 'aria-label': 'Built-in icons', style: memo.color ? { color: memo.color } : null },
        Object.keys(GLYPHS).map((name) => h('button', {
          type: 'button',
          class: `glyph-pick${memo.builtin === name ? ' on' : ''}`,
          title: name,
          role: 'option',
          'aria-selected': String(memo.builtin === name),
          onclick: () => {
            memo.builtin = name;
            render();
          },
        }, glyphPreview(name, 20)))),
      h('div', { class: 'glyph-color' },
        h('span', { class: 'muted small' }, 'Colour'),
        colorPicker(memo.color, (c) => {
          memo.color = c;
          render();
        }, 'Icon colour', { none: 'Usual colour' }))];
    } else if (mode === 'emoji') {
      const input = h('input', {
        id: `${id}-emoji`,
        class: 'emoji-input',
        maxlength: 16,
        value: memo.emoji,
        placeholder: '🖥️',
        'aria-label': 'Emoji',
        oninput: (e) => {
          memo.emoji = e.target.value.trim();
          refresh();
        },
      });
      controls = h('div', { class: 'emoji-row' }, input,
        EMOJI.map((em) => h('button', {
          type: 'button',
          class: 'emoji-pick',
          onclick: () => {
            memo.emoji = em;
            input.value = em;
            refresh();
          },
        }, em)));
    } else if (mode === 'url') {
      controls = h('input', {
        id: `${id}-url`,
        type: 'url',
        value: memo.url,
        placeholder: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/proxmox.svg',
        'aria-label': 'Image URL',
        oninput: (e) => {
          memo.url = e.target.value.trim();
        },
        onchange: refresh,
      });
      help = 'Upstream Kuma downloads and caches the image, so the browser never has to reach that site. The dashboard-icons project has logos for most self-hosted apps.';
    } else if (mode === 'upload') {
      controls = h('input', {
        type: 'file',
        accept: 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/x-icon,.ico',
        'aria-label': 'Icon image',
        onchange: async (e) => {
          const file = e.target.files[0];
          if (!file) return;
          try {
            upload = await toIconDataUrl(file);
            refresh();
          } catch {
            toast('Couldn’t read that image', 'error');
          }
        },
      });
      help = 'PNG, JPEG, GIF, WebP, SVG or ICO. It is shrunk to 128 px.';
    }
    fill(el,
      h('label', { for: `${id}-mode` }, label),
      h('div', { class: 'icon-row' },
        previewBox,
        h('div', { class: 'icon-controls' },
          h('select', {
            id: `${id}-mode`,
            onchange: (e) => {
              mode = e.target.value;
              render();
            },
          }, modes.map(([k, text]) => h('option', { value: k, selected: mode === k }, text))),
          controls)),
      sizerBox,
      help ? h('small', null, help) : null);
  };
  render();

  return {
    el,
    render,
    spec: () => {
      if (mode === 'auto') return '';
      if (mode === 'none' || mode === 'upload') return mode;
      if (mode === 'builtin') return `builtin:${memo.builtin}${memo.color ? `:${memo.color}` : ''}`;
      return memo[mode] ? `${mode}:${memo[mode]}` : '';
    },
    data: () => (mode === 'upload' ? upload : null),
    size: () => sizePct,
    problem: () => {
      if (mode === 'emoji' && !memo.emoji) return 'Enter an emoji for the icon, or pick another option';
      if (mode === 'url' && !memo.url) return 'Enter an image URL for the icon, or pick another option';
      if (mode === 'upload' && !upload && !current) return 'Choose an image to upload for the icon';
      return null;
    },
  };
}

// Everything reachable downstream of `start` in the edited graph.
function downstream(childMap, start) {
  const seen = new Set();
  const queue = [start];
  while (queue.length) {
    for (const c of childMap.get(queue.shift()) ?? []) {
      if (!seen.has(c)) {
        seen.add(c);
        queue.push(c);
      }
    }
  }
  return seen;
}

export async function renderMonitorForm(root, { state, id, presetParent, navigate }) {
  const [existing, channels, rules, problems, info] = await Promise.all([
    id ? api(`monitors/${id}`) : null,
    api('notifications'),
    api('rules'),
    api('problems'),
    api('info'),
  ]);
  const self = id ?? 'new';
  const draft = existing
    ? structuredClone(existing)
    : {
      name: '', type: 'http', config: {}, interval: 60, retries: 1, retryInterval: 20, timeout: 10,
      resendInterval: 0, parentMode: 'all', description: '', active: true,
      parentIds: presetParent ? [presetParent] : [], childIds: [],
    };
  const monitors = state.monitors;
  const nameOf = (mid) => monitors.find((m) => m.id === mid)?.name ?? `#${mid}`;

  const childMapWithDraft = () => {
    const map = new Map(monitors.map((m) => [m.id, new Set(m.children)]));
    map.set(self, new Set(draft.childIds));
    for (const [pid, kids] of map) if (pid !== self) kids.delete(self);
    for (const p of draft.parentIds) map.get(p)?.add(self);
    return map;
  };

  const form = h('form', { class: 'card form', novalidate: true });
  const typeBox = h('div');
  const hierarchyBox = h('div');
  const tagsBox = h('div', { class: 'field' });
  const alertsBox = h('div', { class: 'alert-route' });

  // a picked host or entity names a monitor that has no name yet
  const autoName = (name) => {
    const input = form.querySelector('#f-name');
    if (!draft.name.trim() || draft.name === draft.autoName) {
      draft.name = name;
      draft.autoName = name;
      if (input) input.value = name;
    }
  };

  // Home Assistant and Zabbix monitors are offered once that source is
  // connected (Settings → Sources); a monitor's own type always is.
  let connected = null; // the kinds with a source, once known
  const typeHint = h('small');
  const typeOptions = () => {
    const hidden = Object.keys(NEEDS_SOURCE).filter((k) => k !== draft.type && !connected?.has(NEEDS_SOURCE[k]));
    fill(typeHint, connected && hidden.length ? ['Connect ', hidden.map((k) => TYPE_LABEL[k]).join(' or '), ' in ', h('a', { href: '#/settings/sources' }, 'Settings → Sources'), ' to add those monitors.'] : null);
    return Object.entries(TYPE_LABEL).filter(([k]) => !hidden.includes(k)).map(([k, v]) => h('option', { value: k, selected: draft.type === k }, v));
  };
  const typeSelect = h('select', {
    id: 'f-type',
    onchange: (e) => {
      draft.type = e.target.value;
      draft.config = {};
      renderType();
      renderIcon();
    },
  }, typeOptions());
  api('sources').then((r) => {
    connected = new Set(Object.entries({ homeassistant: r.homeassistant.servers, zabbix: r.zabbix.servers }).filter(([, l]) => l.length).map(([k]) => k));
    fill(typeSelect, typeOptions());
  }).catch(() => {});

  const renderType = () => {
    fill(typeBox, 
      h('p', { class: 'help' }, TYPE_HELP[draft.type]),
      draft.type === 'zabbix' ? zabbixFields(draft, autoName) : null,
      draft.type === 'ha_entity' ? haFields(draft, autoName) : null,
      TYPE_FIELDS[draft.type].map((f) => field(f, draft.config[f.key], (v) => { draft.config[f.key] = v; })),
      draft.type === 'push' ? pushInfo() : null);
  };

  // Icon. Left on automatic, the monitor takes its tags' icon if one has one.
  draft.icon ??= '';
  const live = id ? state.byId.get(id)?.icon : null; // the icon shown right now
  const tagIcon = () => state.tags.find((t) => t.icon && draft.tagIds?.includes(t.id));
  const icon = iconChooser({
    id: 'f-icon',
    spec: draft.icon,
    modes: ICON_MODES,
    size: draft.iconSize ?? 100,
    current: existing?.icon === 'upload' ? live : null,
    autoPreview: () => {
      const t = tagIcon();
      if (t) return tagIconView(t);
      if (draft.type === 'group') return { kind: 'builtin', name: 'folder' };
      if (['http', 'minecraft'].includes(draft.type) && existing?.icon === '' && existing.type === draft.type) return live;
      if (draft.type === 'minecraft') return { kind: 'builtin', name: 'gamepad' };
      return null;
    },
    autoHelp: () => {
      const t = tagIcon();
      if (t) return `Uses the icon of its ${t.name} tag. Change it under Settings → Tags.`;
      return draft.type === 'http'
        ? 'Uses the website’s favicon (unless one of its tags has an icon). Upstream Kuma fetches it after you save, and re-checks it weekly.'
        : draft.type === 'minecraft' ? 'Uses the server’s own icon (the one in the multiplayer list), fetched after you save.'
          : draft.type === 'group' ? 'Groups show a folder.' : 'Uses the icon of the first of its tags that has one. Otherwise HTTP monitors show the website’s favicon, Minecraft servers their server icon, and groups a folder.';
    },
  });
  const renderIcon = () => icon.render();

  const pushInfo = () => {
    if (!existing?.pushToken) return h('p', { class: 'help' }, 'Save the monitor to get its push URL.');
    const path = `api/push/${existing.pushToken}`;
    // Under HA the page is served through ingress, so its address is no use
    // to other services; standalone, it is exactly the right one.
    const url = info.addon ? `http://<home-assistant-host>:<port>/${path}` : new URL(path, location.origin + location.pathname).href;
    return h('div', { class: 'push-info' },
      h('label', null, 'Push URL'),
      h('code', null, `${url}?status=up&msg=OK&ping=`),
      h('small', null, info.addon
        ? 'Map the add-on port under Settings → Add-ons → Upstream Kuma → Network to make this reachable. Add ?status=down to report a failure.'
        : 'Whatever sends the pushes must be able to reach this address. Add ?status=down to report a failure.'));
  };

  const chipList = (ids, onRemove, empty) => ids.length
    ? h('div', { class: 'chips' }, ids.map((mid) => h('span', { class: 'chip' },
      h('span', { class: `dot ${monitors.find((m) => m.id === mid)?.status ?? 'pending'}` }),
      nameOf(mid),
      h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${nameOf(mid)}`, onclick: () => onRemove(mid) }, '×'))))
    : h('p', { class: 'muted small' }, empty);

  const adder = (label, candidates, onAdd) => h('select', {
    class: 'adder',
    onchange: (e) => {
      if (e.target.value) onAdd(Number(e.target.value));
    },
  },
  h('option', { value: '' }, label),
  candidates.map((m) => h('option', { value: m.id }, m.name)));

  // Tags. Newly added ones can also go on everything downstream.
  draft.tagIds ??= [];
  const tags = [...state.tags];
  let tagsDownstream = false;
  const addedTags = () => draft.tagIds.filter((t) => !(existing?.tagIds ?? []).includes(t));
  const renderTags = () => {
    const byId = new Map(tags.map((t) => [t.id, t]));
    const others = tags.filter((t) => !draft.tagIds.includes(t.id));
    const added = addedTags().map((t) => byId.get(t)?.name).filter(Boolean);
    if (!draft.childIds.length || !added.length) tagsDownstream = false; // starts unticked whenever it reappears
    if (!icon.spec()) icon.render(); // its automatic icon may come from a tag
    fill(tagsBox,
      h('label', { for: 'f-tag-add' }, 'Tags'),
      h('div', { class: 'tag-edit' },
        draft.tagIds.map((t) => byId.get(t)).filter(Boolean).map((t) => tagPill(t, {
          extra: h('button', {
            type: 'button',
            class: 'tag-x',
            'aria-label': `Remove tag ${t.name}`,
            onclick: () => {
              draft.tagIds = draft.tagIds.filter((x) => x !== t.id);
              renderTags();
            },
          }, '×'),
        })),
        h('select', {
          id: 'f-tag-add',
          class: 'adder',
          onchange: (e) => {
            const v = e.target.value;
            if (v === 'new') {
              newTagDialog(tags, (tag) => {
                tags.push(tag);
                draft.tagIds.push(tag.id);
                renderTags();
              });
              e.target.value = '';
              return;
            }
            if (v) draft.tagIds.push(Number(v));
            renderTags();
          },
        },
        h('option', { value: '' }, '+ Add tag…'),
        others.map((t) => h('option', { value: t.id }, t.name)),
        h('option', { value: 'new' }, 'New tag…'))),
      draft.childIds.length && added.length ? h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: tagsDownstream, onchange: (e) => { tagsDownstream = e.target.checked; } }),
        h('span', null, `Also add ${added.join(', ')} to everything downstream of this monitor`)) : null,
      h('small', null, 'Tags group monitors across the hierarchy (by site, owner…). Filter by them in the sidebar, and pick which alerts go where in Settings → Notifications.'));
    renderAlertRoute();
  };

  // Where its alerts go, from the notification rules and the tags picked above.
  const renderAlertRoute = () => {
    const problem = problems.find((p) => p.kind === 'down');
    const { channelIds } = matchRules({ rules, tags, tagsOf: () => draft.tagIds }, { problemId: problem?.id, severity: 'severe', monitorId: self });
    const to = channels.filter((c) => channelIds.has(c.id));
    fill(alertsBox,
      to.length
        ? h('p', { class: 'alert-route-to' }, 'When it is down, the alert goes to',
          to.map((c) => h('span', { class: `rule-chip${c.active ? '' : ' inactive'}`, title: c.active ? null : 'Inactive: nothing is sent' }, c.name)))
        : h('p', { class: 'muted' }, channels.length ? 'No notification rule matches this monitor, so its alerts are not sent anywhere.' : 'There are no notification channels yet, so alerts are not sent anywhere.'),
      h('p', { class: 'help' }, 'Which alerts go where is set by tag under ', h('a', { href: '#/settings/notifications' }, 'Notifications'),
        '. Alerts are sent for the monitor that is actually down (the top of the affected branch).'));
  };

  const renderHierarchy = () => {
    const map = childMapWithDraft();
    const below = downstream(map, self);
    const parentCandidates = monitors.filter((m) => m.id !== self && !draft.parentIds.includes(m.id) && !below.has(m.id));
    const childCandidates = monitors.filter((m) => m.id !== self && !draft.childIds.includes(m.id) && !downstream(map, m.id).has(self));

    fill(hierarchyBox, 
      h('div', { class: 'rel-grid' },
        h('div', { class: 'rel' },
          h('h4', null, h('span', { class: 'rel-icon up' }, '↑'), 'Parent monitors'),
          h('small', null, 'Upstream. If a parent is down, this monitor is not checked and is listed in the parent’s alert instead.'),
          chipList(draft.parentIds, (mid) => {
            draft.parentIds = draft.parentIds.filter((x) => x !== mid);
            renderHierarchy();
          }, 'None — this is a top-level monitor.'),
          adder('+ Add parent…', parentCandidates, (mid) => {
            draft.parentIds.push(mid);
            renderHierarchy();
          }),
          draft.parentIds.length > 1 ? h('div', { class: 'field mode' },
            h('label', null, 'With more than one parent'),
            ['all', 'any'].map((mode) => h('label', { class: 'check' },
              h('input', { type: 'radio', name: 'parentMode', checked: draft.parentMode === mode, onchange: () => { draft.parentMode = mode; } }),
              h('span', null, mode === 'all'
                ? 'Blocked if any parent is down (depends on all of them)'
                : 'Blocked only if every parent is down (redundant paths)')))) : null),
        h('div', { class: 'rel' },
          h('h4', null, h('span', { class: 'rel-icon down' }, '↓'), 'Dependent monitors'),
          h('small', null, 'Downstream. These are skipped while this monitor is down.'),
          chipList(draft.childIds, (mid) => {
            draft.childIds = draft.childIds.filter((x) => x !== mid);
            renderHierarchy();
          }, 'None.'),
          adder('+ Add dependent…', childCandidates, (mid) => {
            draft.childIds.push(mid);
            renderHierarchy();
          }))),
      h('p', { class: 'help' }, 'These stay in sync: adding a parent here lists this monitor as that parent’s dependent, and vice versa. Monitors that would create a loop are hidden.'));
    renderTags(); // the "also downstream" option depends on having dependents
  };

  const num = (key, label, help, min) => h('div', { class: 'field' },
    h('label', { for: `f-${key}` }, label),
    h('input', { id: `f-${key}`, type: 'number', min, value: draft[key], oninput: (e) => { draft[key] = Number(e.target.value); } }),
    help ? h('small', null, help) : null);

  form.append(
    h('h2', null, existing ? `Edit ${existing.name}` : 'Add monitor'),
    h('section', null,
      h('h3', null, 'General'),
      h('div', { class: 'grid-2' },
        h('div', { class: 'field' },
          h('label', { for: 'f-type' }, 'Monitor type'),
          typeSelect,
          typeHint),
        h('div', { class: 'field' },
          h('label', { for: 'f-name' }, 'Friendly name'),
          h('input', { id: 'f-name', required: true, value: draft.name, placeholder: 'Host 2', oninput: (e) => { draft.name = e.target.value; } }))),
      typeBox,
      h('div', { class: 'field' },
        h('label', { for: 'f-desc' }, 'Description (optional)'),
        h('input', { id: 'f-desc', value: draft.description, oninput: (e) => { draft.description = e.target.value; } })),
      icon.el,
      tagsBox),
    h('section', null,
      h('h3', null, 'Hierarchy'),
      hierarchyBox),
    h('section', { class: 'timing' },
      h('h3', null, 'Timing'),
      h('div', { class: 'grid-3' },
        num('interval', 'Check every (s)', null, 10),
        num('retries', 'Retries before down', 'Failures in a row before it counts as down', 0),
        num('retryInterval', 'Retry every (s)', null, 5),
        num('timeout', 'Timeout (s)', null, 1),
        num('resendInterval', 'Remind every N down checks', '0 = alert once', 0))),
    h('section', null,
      h('h3', null, 'Alerts'),
      alertsBox),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: () => history.back() }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, existing ? 'Save' : 'Create monitor')));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const missing = TYPE_FIELDS[draft.type].find((f) => f.required && !String(draft.config[f.key] ?? '').trim());
    if (!draft.name.trim()) return toast('Name is required', 'error');
    if (missing) return toast(`${missing.label} is required`, 'error');
    const iconProblem = icon.problem();
    if (iconProblem) return toast(iconProblem, 'error');
    draft.icon = icon.spec();
    draft.iconSize = icon.size();
    if (icon.data()) draft.iconData = icon.data();
    else delete draft.iconData;
    delete draft.autoName;
    draft.tagsDownstream = tagsDownstream && addedTags().length > 0;
    for (const f of TYPE_FIELDS[draft.type]) if (f.def && draft.config[f.key] == null) draft.config[f.key] = f.def;
    try {
      const saved = await api(existing ? `monitors/${existing.id}` : 'monitors', {
        method: existing ? 'PUT' : 'POST',
        body: draft,
      });
      toast(existing ? 'Saved' : 'Monitor created', 'success');
      navigate(`#/monitor/${saved.id}`);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  renderType();
  renderIcon();
  renderHierarchy();
  fill(root, form);
}

// `alertAll`: for a new channel, start with "send it everything" ticked.
export function renderNotificationForm(root, { catalog, existing, onDone, alertAll = false }) {
  const draft = existing
    ? structuredClone(existing)
    : { name: '', type: 'homeassistant', config: {}, active: true, alertAll };
  const fieldsBox = h('div');
  const renderFields = () => fill(fieldsBox,
    catalog[draft.type].help ? h('p', { class: 'help' }, catalog[draft.type].help) : null,
    catalog[draft.type].fields.map((f) => field(f, draft.config[f.key], (v) => { draft.config[f.key] = v; })));

  const form = h('form', { class: 'card form' },
    h('h2', null, existing ? `Edit ${existing.name}` : 'Add notification channel'),
    h('div', { class: 'grid-2' },
      h('div', { class: 'field' },
        h('label', { for: 'n-type' }, 'Type'),
        h('select', {
          id: 'n-type',
          onchange: (e) => {
            draft.type = e.target.value;
            draft.config = {};
            renderFields();
          },
        }, Object.entries(catalog).map(([k, v]) => h('option', { value: k, selected: draft.type === k }, v.label)))),
      h('div', { class: 'field' },
        h('label', { for: 'n-name' }, 'Name'),
        h('input', { id: 'n-name', value: draft.name, placeholder: 'My phone', oninput: (e) => { draft.name = e.target.value; } }))),
    fieldsBox,
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: draft.active, onchange: (e) => { draft.active = e.target.checked; } }),
      h('span', null, 'Active')),
    existing ? null : h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: draft.alertAll, onchange: (e) => { draft.alertAll = e.target.checked; } }),
      h('span', null, 'Send it every alert for every monitor (adds a rule you can change later)')),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: () => onDone() }, 'Cancel'),
      h('button', {
        type: 'button',
        class: 'btn',
        onclick: async () => {
          try {
            await api('notifications/test', { method: 'POST', body: { ...draft, id: existing?.id } });
            toast('Test notification sent', 'success');
          } catch (err) {
            toast(`Test failed: ${err.message}`, 'error');
          }
        },
      }, 'Send test'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Save')));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api(existing ? `notifications/${existing.id}` : 'notifications', { method: existing ? 'PUT' : 'POST', body: draft });
      toast('Saved', 'success');
      onDone();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  renderFields();
  fill(root, form);
}
