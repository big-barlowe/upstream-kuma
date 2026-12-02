// The Actions page (#/actions): changes made through the app in the last
// 30 days (src/actions.js on the server), newest first, each with what it
// changed and an Undo. Undo first asks the server what it would do (a dry
// run) and shows that, including what it would leave alone because it was
// changed again since.

import { api, h, fill, toast, modal, fmtAgo, fmtTime } from './util.js';
import { actionIcon } from './icons.js';
import { tagPill } from './tags.js';

const PAGE = 50;
const CHIPS = 24; // names shown per group before "+N more"

let refreshFn = null;

// Called by app.js when the state changes (a change elsewhere may be logged).
export const refreshActions = () => refreshFn?.();

export async function renderActions(main, { state, tabs, afterChange }) {
  let limit = PAGE;
  let shown = '';
  const open = new Map(); // action id -> its detail row, kept across repaints
  const listBox = h('div', { class: 'card actions-card' });
  const intro = h('p', { class: 'muted' }, 'Changes to monitors, tags and notifications. Undo reverses one, but leaves alone anything that has been changed again since.');
  fill(main, h('div', { class: 'stack' },
    tabs,
    h('div', { class: 'page-head' }, h('h1', null, 'Actions'), intro),
    listBox));

  const load = async () => {
    const res = await api(`actions?limit=${limit}`);
    intro.textContent = `Changes to monitors, tags and notifications from the last ${res.days} days. Undo reverses one, but leaves alone anything that has been changed again since.`;
    return res.actions;
  };

  const paint = (actions) => {
    const key = JSON.stringify(actions);
    if (key === shown) return;
    shown = key;
    if (!actions.length) {
      fill(listBox, h('p', { class: 'muted actions-empty' }, 'Nothing yet. Changes made from now on show up here.'));
      return;
    }
    const rows = [];
    for (const a of actions) {
      const detail = open.get(a.id);
      const toggle = h('button', {
        type: 'button',
        class: 'action-sum',
        'aria-expanded': detail ? 'true' : 'false',
        title: 'Show what it changed',
        onclick: () => {
          if (open.has(a.id)) open.delete(a.id);
          else open.set(a.id, detailRow(a, state));
          shown = '';
          paint(actions);
        },
      }, h('span', { class: 'action-caret', 'aria-hidden': 'true' }, '▸'), h('span', { class: 'action-text' }, summaryView(a, state)));
      rows.push(h('tr', { class: `action-row${a.undone ? ' undone' : ''}${a.kind === 'undo' ? ' is-undo' : ''}` },
        h('td', { class: 'action-when', title: fmtTime(a.at) }, fmtAgo(a.at)),
        h('td', { class: 'action-what' }, toggle,
          h('span', { class: 'action-count muted' }, `${a.count} ${a.count === 1 ? 'change' : 'changes'}`,
            // phones: no When column
            h('span', { class: 'action-when-inline' }, ` · ${fmtAgo(a.at)}${a.actor ? ` · ${a.actor}` : ''}`))),
        h('td', { class: 'action-by' }, a.actor ?? h('span', { class: 'muted', title: 'No account: sign-in is turned off' }, '—')),
        h('td', { class: 'action-undo' }, a.undone
          ? h('span', { class: 'action-undone', title: `${fmtTime(a.undone.at)}${a.undone.actor ? ` by ${a.undone.actor}` : ''}` },
            'Undone', a.undone.actor ? ` by ${a.undone.actor}` : '', h('span', { class: 'muted' }, ` · ${fmtAgo(a.undone.at)}`))
          : h('button', {
            type: 'button',
            class: 'btn small action-undo-btn',
            title: a.kind === 'undo' ? 'Undo this undo (redo what it undid)' : 'Undo this',
            onclick: () => undoAction(a, state, async () => {
              await afterChange();
              await refresh();
            }),
          }, actionIcon('undo', 14), a.kind === 'undo' ? 'Redo' : 'Undo'))));
      if (detail) rows.push(detail);
    }
    fill(listBox,
      h('div', { class: 'open-wrap' },
        h('table', { class: 'open-table actions-table' },
          h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Action'), h('th', null, 'By'), h('th', null, h('span', { class: 'sr-only' }, 'Undo')))),
          h('tbody', null, rows))),
      actions.length >= limit && h('div', { class: 'actions-more' },
        h('button', { type: 'button', class: 'btn small', onclick: async () => { limit += PAGE; shown = ''; paint(await load()); } }, 'Show older')));
  };

  const refresh = async () => {
    if (!listBox.isConnected) return;
    const actions = await load().catch(() => null);
    if (actions && listBox.isConnected) paint(actions);
  };
  refreshFn = refresh;
  paint(await load());
}

// The row under an action that lists what it changed (loaded once opened).
function detailRow(a, state) {
  const cell = h('td', { colspan: 4 }, h('p', { class: 'muted small' }, 'Loading…'));
  api(`actions/${a.id}`)
    .then((d) => fill(cell, changeList(d.changes, state)))
    .catch((err) => fill(cell, h('p', { class: 'muted small' }, err.message)));
  return h('tr', { class: 'action-detail' }, cell);
}

const plural = (type, n) => `${n} ${type.toLowerCase()}${n === 1 ? '' : 's'}`;
const WHAT = { added: 'Added', deleted: 'Deleted', changed: 'Changed' };

// Changes as the server describes them, with the same change on many things
// shown once ("Tags +Home" on 98 monitors).
export function changeList(changes, state) {
  const groups = new Map();
  for (const c of changes) {
    const key = JSON.stringify([c.type, c.what, c.fields]);
    if (!groups.has(key)) groups.set(key, { ...c, items: [] });
    groups.get(key).items.push(c);
  }
  return h('div', { class: 'chg-list' }, [...groups.values()].map((g) => h('div', { class: 'chg' },
    h('div', { class: 'chg-head' }, h('span', { class: `chg-what ${g.what}` }, WHAT[g.what]), ' ', plural(g.type, g.items.length)),
    g.fields.length > 0 && h('ul', { class: 'chg-fields' }, g.fields.map((f) => h('li', null,
      h('span', { class: 'chg-label' }, f.label),
      f.add || f.remove
        ? h('span', { class: 'chg-set' },
          f.add.map((x) => h('span', { class: 'chg-ref add', title: `Added ${x.name}` }, h('span', { class: 'chg-sign', 'aria-label': 'added' }, '+'), refChip(f.ref, x, state))),
          f.remove.map((x) => h('span', { class: 'chg-ref remove', title: `Removed ${x.name}` }, h('span', { class: 'chg-sign', 'aria-label': 'removed' }, '−'), refChip(f.ref, x, state))))
        : [h('span', { class: 'chg-from' }, f.from), h('span', { class: 'chg-arrow', 'aria-label': 'to' }, '→'), h('span', { class: 'chg-to' }, f.to)]))),
    nameChips(g.items, state))));
}

// A monitor as a box with its status dot (a link while it exists), a tag as
// its pill: how the rest of the app shows them. `link: false` inside a
// button; `name` overrides the current one (a summary keeps the name it had).
function monChip(id, name, state, { link = true, then = false } = {}) {
  const m = state.byId.get(id);
  if (!m) return h('span', { class: 'chip box gone', title: 'Not there any more' }, name);
  return h(link ? 'a' : 'span', { class: `chip ${link ? 'link' : 'box'}`, href: link ? `#/monitor/${id}` : null },
    h('span', { class: `dot ${m.status}` }), then ? name : m.name);
}

function tagChip(id, name, state, { then = false } = {}) {
  const t = state.tagById.get(id);
  return t ? tagPill(then ? { ...t, name } : t) : tagPill({ name, color: '#94a3b8' }, { cls: 'gone', title: 'Not there any more' });
}

// An action's summary with its tags and monitors drawn (by their names then).
const summaryView = (a, state) => (a.parts ?? [a.summary]).map((p) => (typeof p === 'string' ? p
  : p.kind === 't' ? tagChip(p.id, p.name, state, { then: true })
    : monChip(p.id, p.name, state, { link: false, then: true })));

const refChip = (ref, x, state) => (ref === 't' ? tagChip : monChip)(x.id, x.name, state);

function nameChips(items, state) {
  const box = h('div', { class: 'chg-items' });
  const chip = (c) => (c.kind === 'm' ? monChip(c.id, c.name, state)
    : c.kind === 't' ? tagChip(c.id, c.name, state)
      : h('span', { class: 'chip box' }, c.name));
  const show = (all) => fill(box, (all ? items : items.slice(0, CHIPS)).map(chip),
    !all && items.length > CHIPS && h('button', { type: 'button', class: 'btn small ghost', onclick: () => show(true) }, `+${items.length - CHIPS} more`));
  show(false);
  return box;
}

async function undoAction(a, state, done) {
  let preview;
  try {
    preview = await api(`actions/${a.id}/undo`, { method: 'POST', body: { dryRun: true } });
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  const { changes, skipped } = preview;
  const restored = changes.some((c) => c.kind === 'm' && c.what === 'added');
  const body = h('div', { class: 'undo-preview' },
    changes.length
      ? [h('p', null, a.kind === 'undo' ? 'Redoing it changes this:' : 'Undoing it changes this:'), changeList(changes, state)]
      : h('p', null, 'There is nothing left to undo: everything it changed has been changed again since.'),
    restored && h('p', { class: 'muted small' }, 'Monitors that come back start a new history: their old heartbeats were deleted with them.'),
    skipped.length > 0 && [
      h('p', { class: 'undo-skip-head' }, `Left alone, because of later changes (${skipped.length}):`),
      h('ul', { class: 'undo-skipped' }, skipped.map((s) => h('li', null, h('b', null, s.name), ` ${s.reason}`)))]);
  modal(`${a.kind === 'undo' ? 'Redo' : 'Undo'} “${a.summary}”?`, body, changes.length ? [{
    label: a.kind === 'undo' ? 'Redo' : 'Undo',
    onClick: async () => {
      try {
        const res = await api(`actions/${a.id}/undo`, { method: 'POST', body: {} });
        toast(res.skipped.length ? `Done. ${res.skipped.length} left alone because of later changes.` : 'Done', 'success');
        await done();
      } catch (err) {
        toast(err.message, 'error');
        return false;
      }
    },
  }] : []);
}
