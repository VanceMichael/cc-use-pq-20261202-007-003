import { id, int } from '../domain/input.js';
import { canRead, findCase, findReach, overlaps, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, Interval, State } from '../domain/model.js';
import { blockage } from '../routing/availability.js';
import { fingerprint } from '../workflow/journal.js';
import { reconcileCase, reconcileWindow } from '../workflow/offline.js';

function visibility(state: State, record: Case, actor: string) {
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查阅该申请的现场材料', 403);
  const who = principal(state.catalog, actor);
  if (who.role === 'custodian') {
    return (reach: string) => findReach(state.catalog, reach).custodian === actor;
  }
  return () => true;
}

export function fieldPacket(state: State, actor: string, caseRef: unknown) {
  const record = findCase(state, id(caseRef, 'case'));
  const scope = visibility(state, record, actor);
  const offline = reconcileCase(state, record);
  const offlineLegs = new Map(offline.legs.map(item => [item.leg, item]));
  const legs = record.plan.legs.flatMap((leg, index) => {
    if (!scope(leg.reach)) return [];
    const blockers = blockage(state.closures, leg.reach, leg).map(({ id, reason, start, end }) =>
      ({ id, reason, start, end }));
    const crossed = record.travel.crossings.find(item => item.leg === index);
    const remote = offlineLegs.get(index);
    const status = crossed || record.travel.inside?.leg === index ?
      (crossed ? 'cleared' : 'inside') :
      remote?.present ? 'inside' :
      remote?.dispute ? 'disputed' :
      blockers.length ? 'blocked' :
      remote?.entered ? 'cleared' : 'upcoming';
    return [{
      ...leg, index,
      fromName: state.catalog.posts.find(post => post.id === leg.from)!.label,
      toName: state.catalog.posts.find(post => post.id === leg.to)!.label,
      custodian: findReach(state.catalog, leg.reach).custodian,
      status, blockers,
      crossed: crossed ?? null,
      offline: remote && (remote.entered || remote.dispute || remote.status) ? {
        entered: remote.entered,
        entryAt: remote.entryAt,
        leftAt: remote.leftAt,
        status: remote.status,
        disposition: remote.disposition,
        dispute: remote.dispute,
      } : null,
    }];
  });
  const content = {
    case: record.request.id,
    version: state.version,
    revision: record.revision,
    at: state.lastAt,
    phase: record.phase,
    scope: 'permit-revision',
    window: { start: record.plan.start, end: record.plan.end },
    timeBasis: 'monotonic-minute',
    party: record.request.party,
    escort: record.plan.escort,
    permitDigest: record.receipt?.digest ?? null,
    boundRevision: record.revision,
    legs,
  };
  return { ...content, packetDigest: fingerprint(content) };
}

interface Finding {
  case: string;
  reach: string;
  kind: 'overdue-exit' | 'closed-while-in-field' | 'missed-leg' | 'needs-replan' | 'awaiting-handoff'
    | 'field-dispute' | 'refused-entry';
  plannedAt: number;
  actualAt?: number;
  closure?: string;
}

function fieldFindings(state: State, record: Case): Finding[] {
  const result = reconcileCase(state, record);
  const rows: Finding[] = [];
  for (const leg of result.legs) {
    if (leg.dispute) rows.push({
      case: record.request.id, reach: leg.reach, kind: 'field-dispute',
      plannedAt: leg.entryAt ?? record.plan.legs[leg.leg].start, actualAt: leg.entryAt ?? undefined,
    });
    if (leg.status === 'attempted-after-closure' && !leg.entered) rows.push({
      case: record.request.id, reach: leg.reach, kind: 'refused-entry',
      plannedAt: leg.entryAt ?? record.plan.legs[leg.leg].start, actualAt: leg.entryAt ?? undefined,
    });
  }
  for (const dispute of result.disputes) {
    if (dispute.leg !== null) continue;
    rows.push({
      case: record.request.id, reach: dispute.reach ?? record.plan.legs[0].reach,
      kind: 'field-dispute', plannedAt: dispute.openedAt,
    });
  }
  return rows;
}

function findings(state: State, record: Case): Finding[] {
  const rows: Finding[] = [];
  const current = record.plan.legs[record.travel.cursor];
  if (record.phase === 'suspended') {
    for (const leg of record.plan.legs) {
      for (const closure of blockage(state.closures, leg.reach, leg)) {
        rows.push({
          case: record.request.id, reach: leg.reach,
          kind: 'needs-replan', plannedAt: leg.start, closure: closure.id,
        });
      }
    }
    if (!rows.length) rows.push({ case: record.request.id, reach: record.plan.legs[0].reach,
      kind: 'needs-replan', plannedAt: record.plan.start });
  }
  if (record.phase === 'active' && record.travel.inside && current && current.end <= state.lastAt) {
    rows.push({
      case: record.request.id, reach: current.reach, kind: 'overdue-exit',
      plannedAt: current.end, actualAt: record.travel.inside.at,
    });
  } else if (record.phase === 'active' && !record.travel.inside) {
    if (current && current.start < state.lastAt) {
      rows.push({ case: record.request.id, reach: current.reach, kind: 'missed-leg', plannedAt: current.start });
    } else if (!current) {
      rows.push({ case: record.request.id, reach: record.plan.legs.at(-1)!.reach,
        kind: 'awaiting-handoff', plannedAt: record.plan.end });
    }
  }
  for (const entry of record.travel.crossings) {
    if (entry.disposition !== 'closed-while-inside') continue;
    const leg = record.plan.legs[entry.leg];
    rows.push({ case: record.request.id, reach: leg.reach,
      kind: 'closed-while-in-field', plannedAt: leg.end, actualAt: entry.leftAt });
  }
  rows.push(...fieldFindings(state, record));
  return rows;
}

export function reconcile(state: State, actor: string, start: number, end: number) {
  const role = principal(state.catalog, actor).role;
  requireCondition(role === 'dispatcher' || role === 'custodian',
    'actor-not-allowed', '核对入口只适用于调度员和管理人', 403);
  int(end, 'end', start + 1, start + 1440);
  const window: Interval = { start, end };
  const all = state.cases.filter(record => overlaps(record.plan, window) ||
    (record.travel.finishedAt !== undefined && record.travel.finishedAt >= start && record.travel.finishedAt < end));
  const rows = all.flatMap(record => findings(state, record))
    .filter(line => role === 'dispatcher' || findReach(state.catalog, line.reach).custodian === actor)
    .sort((a, b) => a.plannedAt - b.plannedAt || ordinal(a.case, b.case) ||
      ordinal(a.reach, b.reach) || ordinal(a.kind, b.kind));
  const kinds = [...new Set(rows.map(row => row.kind))].sort(ordinal);
  const countByKind = Object.fromEntries(kinds.map(kind => [kind, rows.filter(row => row.kind === kind).length]));
  const field = reconcileWindow(state, actor, window);
  const content = {
    at: state.lastAt, version: state.version, window, findings: rows, countByKind,
    field: {
      cases: field.cases,
      disputes: field.disputes,
      advisories: field.advisories,
    },
  };
  return { ...content, digest: fingerprint(content) };
}

export function caseReconciliation(state: State, actor: string, caseRef: unknown) {
  const record = findCase(state, id(caseRef, 'case'));
  requireCondition(canRead(record, state.catalog, actor),
    'actor-not-allowed', '不能核对该申请的离线记录', 403);
  const revisions = [...new Set(state.fieldLog.batches
    .filter(batch => batch.case === record.request.id)
    .map(batch => batch.revision))].sort((a, b) => a - b);
  const summaries = revisions.map(revision => reconcileCase(state, record, revision));
  const advisories = state.fieldLog.advisories.filter(item => item.case === record.request.id);
  const content = {
    at: state.lastAt, version: state.version, case: record.request.id,
    currentRevision: record.revision, revisions: summaries, advisories,
  };
  return { ...content, digest: fingerprint(content) };
}
