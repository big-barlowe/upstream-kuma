// Notification rules: "Alert <channels> when <problems> for <tags>". Shared by
// the server (which channels an alert goes to) and the browser (the rules
// page, and the monitor form's "where its alerts go"). It imports only
// filter.js, so it loads under Node too.
//
// A rule is { id, channelIds, problemIds, minSeverity, tagIds, tagMatch, tagExpr, downstream }.
//   problemIds  empty = every problem (of at least minSeverity, if set)
//   tags        tagExpr if set (see filter.js), otherwise tagIds combined by
//               tagMatch ('any' | 'all'); no tags at all = every monitor
//   downstream  the rule also fires when the monitor at fault is untagged but
//               takes tagged monitors down with it (or brings them back)

import { parseTagExpr } from './filter.js';

// Problem severities, least to most. Monitor down is always severe.
export const SEVERITIES = {
  info: { rank: 1, label: 'Info' },
  warning: { rank: 2, label: 'Warning' },
  severe: { rank: 3, label: 'Severe' },
};

// { test(tagIds) } or { error } for a rule that cannot match anything any
// more (its tags were deleted, or its expression no longer parses).
// `types`: the monitor types an expression may name (`type:http`, problem
// definitions' scopes); then the test takes (tagIds, type).
export function ruleTagTest(rule, tags, { types = null } = {}) {
  if (rule.tagExpr) {
    const expr = parseTagExpr(rule.tagExpr, tags, { types });
    if (!expr) return { test: () => true, all: true };
    return expr.error ? { error: expr.error } : { test: expr.test };
  }
  if (!rule.tagIds.length) return { test: () => true, all: true };
  const known = new Set(tags.map((t) => t.id));
  const live = rule.tagIds.filter((id) => known.has(id));
  if (!live.length) return { error: rule.tagIds.length > 1 ? 'Its tags were deleted' : 'Its tag was deleted' };
  return rule.tagMatch === 'all'
    ? { test: (ids) => live.every((t) => ids.includes(t)) }
    : { test: (ids) => live.some((t) => ids.includes(t)) };
}

// A viewer's scope ({ all, tagIds, tagMatch, tagExpr }) as a test of a
// monitor's tag ids. Unlike a rule's, an empty scope matches nothing (`all`
// is the explicit "every monitor"), and deleted tags or a broken expression
// match nothing rather than widening. The server (auth.js) uses it too.
export function scopeTest(scope, tags) {
  if (scope?.all) return () => true;
  if (!scope || (!scope.tagExpr && !scope.tagIds?.length)) return () => false;
  const t = ruleTagTest({ tagIds: scope.tagIds ?? [], tagMatch: scope.tagMatch, tagExpr: scope.tagExpr ?? '' }, tags);
  return t.error || t.all ? () => false : t.test;
}

export const ruleHasProblem = (rule, problemId, severity) => (rule.problemIds.length
  ? rule.problemIds.includes(problemId)
  : !rule.minSeverity || (SEVERITIES[severity]?.rank ?? 0) >= (SEVERITIES[rule.minSeverity]?.rank ?? 0));

// What keeps a rule from sending anything, or null.
export function ruleProblem(rule, { tags, channels }) {
  const tagTest = ruleTagTest(rule, tags);
  if (tagTest.error) return `Not sending: ${tagTest.error}.`;
  if (!rule.channelIds.some((id) => channels.some((c) => c.id === id))) return 'Pick a channel to send to.';
  return null;
}

// The channels (ids) that hear about a problem with `monitorId`, given the
// monitors the alert lists as affected. `tagsOf(id)` returns a monitor's tag
// ids. Returns { channelIds: Set, ruleIds: [] }.
export function matchRules({ rules, tags, tagsOf }, { problemId, severity, monitorId, affectedIds = [] }) {
  const channelIds = new Set();
  const ruleIds = [];
  for (const rule of rules) {
    if (!ruleHasProblem(rule, problemId, severity)) continue;
    const { test, error } = ruleTagTest(rule, tags);
    if (error) continue;
    const hit = test(tagsOf(monitorId)) || (rule.downstream && affectedIds.some((id) => test(tagsOf(id))));
    if (!hit) continue;
    ruleIds.push(rule.id);
    for (const c of rule.channelIds) channelIds.add(c);
  }
  return { channelIds, ruleIds };
}
