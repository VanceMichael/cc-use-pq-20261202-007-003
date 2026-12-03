import { ordinal, findCase, findReach, pointIn, principal, requireCondition } from '../domain/model.js';
import type { Case, Closure, Interval, Itinerary, State } from '../domain/model.js';
import type {
  DisputeDecision, DisputeKind, EntryStatus, FieldAdvisory, FieldBatchHeader,
  FieldDispute, FieldEvent,
} from '../domain/fieldlog.js';
import { readFieldBatch } from '../domain/fieldlog.js';
import { broadcast, include, send } from './journal.js';

export interface LegOutcome {
  leg: number;
  reach: string;
  entryAt: number | null;
  entryBy: string[];
  entered: boolean;
  leftAt: number | null;
  leftBy: string[];
  status: EntryStatus | null;
  disposition: 'normal' | 'closed-while-inside' | null;
  dispute: string | null;
  present: boolean;
}

export interface ObservationOutcome {
  event: string;
  post: string;
  visit: number;
  severity: string;
  adopted: boolean;
  reason: string | null;
}

export interface HandoffOutcome {
  at: number | null;
  disposition: 'normal' | 'abort' | null;
  note: string | null;
  blocked: boolean;
}

export interface CaseReconciliation {
  case: string;
  revision: number;
  permitDigest: string | null;
  legs: LegOutcome[];
  observations: ObservationOutcome[];
  handoff: HandoffOutcome;
  disputes: FieldDispute[];
  present: { reach: string; people: number; since: number }[];
}

export function eventsFor(state: State, caseId: string, revision: number): FieldEvent[] {
  const batches = new Set(state.fieldLog.batches
    .filter(batch => batch.case === caseId && batch.revision === revision)
    .map(batch => batch.id));
  return state.fieldLog.events.filter(event => batches.has(event.batch));
}

export function revisionPlan(record: Case, revision: number): Itinerary {
  if (revision === record.revision) return record.plan;
  const index = record.superseded.findIndex(receipt => receipt.revision === revision);
  requireCondition(index >= 0, 'stale-revision', '该版本没有可核对的签发材料', 409);
  const plan = record.supersededPlans[index];
  requireCondition(plan, 'stale-revision', '该版本的路线材料缺失', 409);
  return plan;
}

export function revisionDigest(record: Case, revision: number): string | null {
  if (revision === record.revision) return record.receipt?.digest ?? null;
  return record.superseded.find(receipt => receipt.revision === revision)?.digest ?? null;
}

function activeClosures(state: State, reach: string, at: number): Closure[] {
  return state.closures.filter(item => {
    if (item.reach !== reach) return false;
    const end = item.liftedAt === undefined ? item.end : Math.min(item.end, item.liftedAt);
    return pointIn({ start: item.start, end: Math.max(item.start, end) }, at);
  });
}

function closureAt(state: State, reach: string, at: number) {
  return activeClosures(state, reach, at)[0] ?? null;
}

function disputeId(record: Case, revision: number, leg: number | null, kind: DisputeKind) {
  return record.request.id + '-r' + revision + (leg === null ? '-x' : '-l' + leg) + '-' + kind;
}

function eventRefs(events: FieldEvent[]) {
  return [...new Set(events.map(event => event.batch + '/' + event.id))].sort(ordinal);
}

function group<T>(events: FieldEvent[], leg: number, kind: T) {
  return events.filter(event => event.kind === kind && event.leg === leg);
}

function uniqueTimes(events: FieldEvent[]) {
  return [...new Set(events.map(event => event.at))].sort((a, b) => a - b);
}

function uniqueActors(events: FieldEvent[]) {
  return [...new Set(events.map(event => event.by))].sort(ordinal);
}

function disputed(disputes: FieldDispute[], leg: number | null, kinds?: DisputeKind[]) {
  return disputes.find(item => item.leg === leg && (kinds === undefined || kinds.includes(item.kind)));
}

/**
 * 按许可版本核对离线回传。该函数为纯函数：重复回传不会改变已经得出的结论，
 * 争议结论以管理人裁定为准。
 */
export function reconcileCase(state: State, record: Case, revision = record.revision): CaseReconciliation {
  const plan = revisionPlan(record, revision);
  const events = eventsFor(state, record.request.id, revision);
  const disputes = state.fieldLog.disputes.filter(item => item.case === record.request.id && item.revision === revision);
  const legs: LegOutcome[] = plan.legs.map((leg, index) => {
    const entries = group(events, index, 'enter');
    const leaves = group(events, index, 'leave');
    const entryTimes = uniqueTimes(entries);
    const leaveTimes = uniqueTimes(leaves);
    const renewed =
      disputed(disputes, index, ['renewed-conflict']) ??
      disputes.find(item => item.leg === null && item.kind === 'renewed-conflict' &&
        item.reach === leg.reach && item.decision === undefined) ?? null;
    const settledEntry =
      disputed(disputes, index, ['post-closure-attempt']) ?? disputed(disputes, index, ['conflicting-entry']);
    const settledExit = disputed(disputes, index, ['conflicting-exit']);
    const openSettledEntry = settledEntry !== undefined && settledEntry.decision === undefined;
    const openSettledExit = settledExit !== undefined && settledExit.decision === undefined;
    const entryDispute = renewed ?? settledEntry;
    const exitDispute = renewed ?? settledExit;
    let status: EntryStatus | null = null;
    let entered = false;
    let entryAt: number | null = null;
    if (entries.length) {
      const closure = closureAt(state, leg.reach, entryTimes[0]);
      if (renewed) {
        // 已裁定的结论保留为可采纳事实；新冲突只挂待裁定标记
        status = renewed.status;
        const earlier = entries.filter(event => !closureAt(state, leg.reach, event.at));
        const earlierTimes = uniqueTimes(earlier);
        if (earlierTimes.length) {
          entered = true;
          entryAt = earlierTimes[0];
        }
      } else if (settledEntry) {
        status = settledEntry.status;
        const accepted = settledEntry.decision === 'accept';
        // 被拒绝的封闭后尝试不抹掉可独立证明的早先入场
        const earlier = entries.filter(event => !closureAt(state, leg.reach, event.at));
        if (accepted) {
          entered = true;
          entryAt = entryTimes.includes(plan.start) ? plan.start : entryTimes[0];
        } else if (settledEntry.decision === 'reject' && earlier.length) {
          const earlierTimes = uniqueTimes(earlier);
          if (earlierTimes.length === 1) {
            entered = true;
            entryAt = earlierTimes[0];
            status = entryAt === leg.start ? 'admitted' : 'entered-before-closure';
          }
        }
      } else if (closure) {
        status = 'attempted-after-closure';
      } else if (entryTimes.length > 1) {
        status = 'indeterminate';
      } else {
        const only = entryTimes[0];
        status = only === leg.start ? 'admitted' : 'entered-before-closure';
        entered = true;
        entryAt = only;
      }
    }
    let leftAt: number | null = null;
    let disposition: LegOutcome['disposition'] = null;
    const exitBlocked = renewed !== null || openSettledExit;
    if (leaves.length && entered && leaveTimes.length === 1 && !exitBlocked) {
      leftAt = leaveTimes[0];
      disposition = activeClosures(state, leg.reach, leftAt).length ||
        (entryAt !== null && state.closures.some(item => {
          if (item.reach !== leg.reach) return false;
          const end = item.liftedAt === undefined ? item.end : Math.min(item.end, item.liftedAt);
          return end > item.start && item.start < leftAt! && end > entryAt!;
        })) ? 'closed-while-inside' : 'normal';
    } else if (leaves.length && entered && (leaveTimes.length > 1 || exitBlocked)) {
      disposition = null;
    }
    const pending = (renewed !== null) || openSettledEntry || openSettledExit ||
      disputes.some(item => item.leg === null && item.decision === undefined && item.reach === leg.reach);
    const present = entered ? leftAt === null : pending;
    return {
      leg: index, reach: leg.reach, entryAt,
      entryBy: uniqueActors(entries), entered, leftAt,
      leftBy: uniqueActors(leaves), status,
      dispute: entryDispute?.id ?? exitDispute?.id ?? null,
      disposition, present,
    };
  });
  const adoptedLegs = new Map(legs.filter(item => item.entered).map(item => [item.leg, item]));
  const observations: ObservationOutcome[] = events.filter(event => event.kind === 'observe')
    .map(event => {
      const draft = event.observation!;
      const supporting = draft.visit === 0 ? adoptedLegs.size > 0 : adoptedLegs.has(draft.visit - 1);
      return {
        event: event.id, post: draft.post, visit: draft.visit, severity: draft.severity,
        adopted: supporting,
        reason: supporting ? null : '缺少可独立证明的到访出入事实，暂不采纳',
      };
    });
  const finish = events.filter(event => event.kind === 'finish')
    .sort((a, b) => a.at - b.at || ordinal(a.id, b.id))[0];
  const blocked = legs.some(item => item.present) ||
    disputes.some(item => item.decision === undefined);
  const handoff: HandoffOutcome = finish ? {
    at: finish.at, disposition: finish.disposition ?? 'normal',
    note: finish.note ?? null, blocked,
  } : { at: null, disposition: null, note: null, blocked: false };
  const present = legs.filter(item => item.present).map(item => {
    const entryEvents = group(events, item.leg, 'enter');
    const leaveEvents = group(events, item.leg, 'leave');
    const candidates = [...entryEvents, ...leaveEvents].map(event => event.at);
    return {
      reach: item.reach, people: record.request.party,
      since: item.entryAt ?? (candidates.length ? Math.min(...candidates) : state.lastAt),
    };
  });
  return {
    case: record.request.id, revision,
    permitDigest: revisionDigest(record, revision),
    legs, observations, handoff, disputes, present,
  };
}

function materializeDispute(state: State, record: Case, revision: number,
  leg: number | null, kind: DisputeKind, status: EntryStatus, reach: string | null,
  evidence: FieldEvent[], now: number): FieldDispute | null {
  const id = disputeId(record, revision, leg, kind);
  if (state.fieldLog.disputes.some(item => item.id === id)) return null;
  const dispute: FieldDispute = {
    id, case: record.request.id, revision, leg, kind, reach, status,
    evidence: eventRefs(evidence), openedAt: now,
  };
  state.fieldLog.disputes.push(dispute);
  include(state, 'system', 'field-dispute-opened', {
    dispute: id, kind, leg, reach, status, evidence: dispute.evidence,
  }, record);
  return dispute;
}

function notifyDispute(state: State, record: Case, dispute: FieldDispute) {
  const plan = revisionPlan(record, dispute.revision);
  const reach = dispute.reach ?? plan.legs[0].reach;
  const custodian = findReach(state.catalog, reach).custodian;
  send(state, custodian, record, 'field-dispute', dispute.id + ' ' + dispute.kind);
}

/**
 * 已裁定争议之后又出现新的冲突记载：已核对结论保持不变，
 * 另开一条待裁定的新争议，确保重复回传不会悄悄改写既定结论。
 */
function reopenIfDecided(state: State, record: Case, revision: number,
  leg: number | null, baseKind: DisputeKind, reach: string | null,
  evidence: FieldEvent[], now: number, currentBatch: string): FieldDispute | null {
  const baseId = disputeId(record, revision, leg, baseKind);
  const base = state.fieldLog.disputes.find(item => item.id === baseId);
  if (!base || base.decision === undefined) return null;
  const sequence = state.fieldLog.disputes
    .filter(item => item.case === record.request.id && item.revision === revision &&
      item.leg === leg && item.kind === 'renewed-conflict').length + 1;
  const id = disputeId(record, revision, leg, 'renewed-conflict') + '-' + sequence;
  if (state.fieldLog.disputes.some(item => item.id === id)) return null;
  const refs = eventRefs(evidence);
  const alreadyCovered = state.fieldLog.disputes
    .filter(item => item.case === record.request.id && item.revision === revision && item.leg === leg)
    .flatMap(item => item.evidence);
  // 共同见过的事件可能经另一批次重传（批次号不同但事件编号相同），
  // 因此按事件编号去重；只有本批次带来全新的冲突记载才重开
  const coveredEventIds = new Set(alreadyCovered.map(ref => ref.slice(ref.indexOf('/') + 1)));
  const introduces = refs.some(ref => {
    const eventId = ref.slice(ref.indexOf('/') + 1);
    return !coveredEventIds.has(eventId) && ref.startsWith(currentBatch + '/');
  });
  if (!introduces) return null;
  const dispute: FieldDispute = {
    id, case: record.request.id, revision, leg, kind: 'renewed-conflict', reach,
    status: 'indeterminate', evidence: refs, openedAt: now,
  };
  state.fieldLog.disputes.push(dispute);
  include(state, 'system', 'field-dispute-reopened', {
    dispute: id, supersedes: baseId, evidence: dispute.evidence,
  }, record);
  return dispute;
}

function materializeAdvisories(state: State, record: Case, summary: CaseReconciliation, now: number): FieldAdvisory[] {
  const created: FieldAdvisory[] = [];
  for (const occupancy of summary.present) {
    for (const other of state.cases) {
      if (other.request.id === record.request.id) continue;
      if (other.phase !== 'held' && other.phase !== 'issued' && other.phase !== 'suspended') continue;
      const overlapLeg = other.plan.legs.findIndex(leg => leg.reach === occupancy.reach && leg.end > now);
      if (overlapLeg < 0) continue;
      // 已完成的现场凭证不回写不撤销；仅对尚未开始的许可单独提示
      if (other.phase === 'issued' && other.plan.start <= now) continue;
      const id = record.request.id + '-r' + record.revision + '-advisory-' + other.request.id + '-' + occupancy.reach;
      if (state.fieldLog.advisories.some(item => item.id === id)) continue;
      const advisory: FieldAdvisory = {
        id, case: other.request.id, revision: other.revision, reach: occupancy.reach,
        leg: overlapLeg, source: record.request.id, notifiedAt: now,
      };
      state.fieldLog.advisories.push(advisory);
      include(state, 'system', 'permit-impact', { advisory: id, source: record.request.id,
        reach: occupancy.reach, leg: overlapLeg }, other);
      broadcast(state, other, 'permit-impact',
        '离线核对发现 ' + occupancy.reach + ' 仍有人在场，本许可需单独评估');
      created.push(advisory);
    }
  }
  return created;
}

function permitActor(state: State, record: Case, actor: string) {
  const escort = state.catalog.escorts.find(item => item.id === record.plan.escort);
  requireCondition(record.request.owner === actor || escort?.principals.includes(actor) === true,
    'actor-not-allowed', '只有本许可的申请团队或引导终端可回传现场记录', 403);
}

export interface SyncResult {
  batch: string;
  case: string;
  revision: number;
  duplicate: boolean;
  stored: number;
  disputesOpened: FieldDispute[];
  advisories: FieldAdvisory[];
  reconciliation: CaseReconciliation;
}

export function syncFieldLog(state: State, actor: string, raw: unknown): SyncResult {
  const batch = readFieldBatch(raw);
  const record = findCase(state, batch.case);
  permitActor(state, record, actor);
  const plan = revisionPlan(record, batch.revision);
  const digest = revisionDigest(record, batch.revision);
  requireCondition(digest !== null, 'wrong-phase', '该版本没有签发凭证，离线材料无法入账', 409);
  requireCondition(digest === batch.permitDigest,
    'wrong-receipt', '离线材料绑定的凭证与该版本不一致', 409);
  requireCondition(!state.fieldLog.batches.some(item => item.id === batch.id),
    'duplicate-batch', '该离线批次已经回传', 409);
  const terminals = new Set([batch.terminal, ...batch.events.map(event => event.by)]);
  for (const person of terminals) {
    const who = principal(state.catalog, person);
    requireCondition(who.role === 'crew' || who.role === 'escort',
      'actor-not-allowed', '离线终端或记录人必须是申请团队或引导员', 403);
  }
  for (const event of batch.events) {
    requireCondition(event.at <= state.lastAt, 'future-event', '离线事件时间不能晚于回传时刻', 422);
    if (event.leg !== undefined) {
      requireCondition(event.leg < plan.legs.length,
        'out-of-scope-leg', '事件引用了本许可版本之外的路段序号', 422);
    }
    if (event.observation) {
      const known = new Set([record.request.from, ...plan.legs.map(leg => leg.to)]);
      requireCondition(known.has(event.observation.post),
        'out-of-scope-post', '观察站点不在本许可版本范围内', 422);
    }
  }
  const header: FieldBatchHeader = {
    id: batch.id, case: batch.case, revision: batch.revision, permitDigest: batch.permitDigest,
    terminal: batch.terminal, capturedFrom: batch.capturedFrom, capturedTo: batch.capturedTo,
  };
  state.fieldLog.batches.push(header);
  state.fieldLog.events.push(...batch.events);
  const events = eventsFor(state, record.request.id, batch.revision);
  const opened: FieldDispute[] = [];
  plan.legs.forEach((leg, index) => {
    const entries = group(events, index, 'enter');
    const leaves = group(events, index, 'leave');
    const entryTimes = uniqueTimes(entries);
    const leaveTimes = uniqueTimes(leaves);
    const closureEntry = entries.find(event => closureAt(state, leg.reach, event.at));
    const baseId = (kind: DisputeKind) => disputeId(record, batch.revision, index, kind);
    const decided = (kind: DisputeKind) => {
      const found = state.fieldLog.disputes.find(item => item.id === baseId(kind));
      return found?.decision !== undefined ? found : undefined;
    };
    // 只对本次新批次实际携带的事件判断是否需要重开，重传的共同事件不算新冲突
    const freshEntries = group(batch.events, index, 'enter');
    const freshLeaves = group(batch.events, index, 'leave');
    if (entries.length && closureEntry) {
      const dispute = materializeDispute(state, record, batch.revision, index,
        'post-closure-attempt', 'attempted-after-closure', leg.reach, entries, state.lastAt);
      if (dispute) opened.push(dispute);
      else if (decided('post-closure-attempt')) {
        const knownEvents = new Set(state.fieldLog.events
          .filter(event => event.kind === 'enter' && event.leg === index &&
            !batch.events.some(fresh => fresh.id === event.id))
          .map(event => event.id));
        const introduces = freshEntries.some(event =>
          closureAt(state, leg.reach, event.at) && !knownEvents.has(event.id));
        if (introduces) {
          const reopened = reopenIfDecided(state, record, batch.revision, index,
            'post-closure-attempt', leg.reach, freshEntries, state.lastAt, batch.id);
          if (reopened) opened.push(reopened);
        }
      }
    } else if (entries.length && entryTimes.length > 1) {
      const dispute = materializeDispute(state, record, batch.revision, index,
        'conflicting-entry', 'indeterminate', leg.reach, entries, state.lastAt);
      if (dispute) opened.push(dispute);
      else if (decided('conflicting-entry')) {
        const knownTimes = new Set(
          state.fieldLog.events
            .filter(event => event.kind === 'enter' && event.leg === index &&
              !batch.events.some(fresh => fresh.id === event.id))
            .map(event => event.at));
        const introducesTime = freshEntries.some(event => !knownTimes.has(event.at));
        if (freshEntries.length && introducesTime) {
          const reopened = reopenIfDecided(state, record, batch.revision, index,
            'conflicting-entry', leg.reach, freshEntries, state.lastAt, batch.id);
          if (reopened) opened.push(reopened);
        }
      }
    }
    if (leaves.length && leaveTimes.length > 1) {
      const dispute = materializeDispute(state, record, batch.revision, index,
        'conflicting-exit', 'indeterminate', leg.reach, leaves, state.lastAt);
      if (dispute) opened.push(dispute);
      else if (decided('conflicting-exit')) {
        const knownTimes = new Set(
          state.fieldLog.events
            .filter(event => event.kind === 'leave' && event.leg === index &&
              !batch.events.some(fresh => fresh.id === event.id))
            .map(event => event.at));
        if (freshLeaves.some(event => !knownTimes.has(event.at))) {
          const reopened = reopenIfDecided(state, record, batch.revision, index,
            'conflicting-exit', leg.reach, freshLeaves, state.lastAt, batch.id);
          if (reopened) opened.push(reopened);
        }
      }
    }
    if (leaves.length && !entries.length) {
      const dispute = materializeDispute(state, record, batch.revision, index,
        'unmatched-exit', 'indeterminate', leg.reach, leaves, state.lastAt);
      if (dispute) opened.push(dispute);
      else if (decided('unmatched-exit') && freshLeaves.length && !freshEntries.length) {
        const knownIds = new Set(state.fieldLog.events
          .filter(event => event.kind === 'leave' && event.leg === index &&
            !batch.events.some(fresh => fresh.id === event.id))
          .map(event => event.id));
        if (freshLeaves.some(event => !knownIds.has(event.id))) {
          const reopened = reopenIfDecided(state, record, batch.revision, index,
            'unmatched-exit', leg.reach, freshLeaves, state.lastAt, batch.id);
          if (reopened) opened.push(reopened);
        }
      }
    }
  });
  const entryLegs = new Set(events.filter(event => event.kind === 'enter').map(event => event.leg!));
  const exitLegs = new Set(events.filter(event => event.kind === 'leave').map(event => event.leg!));
  for (const legIndex of [...exitLegs].sort((a, b) => a - b)) {
    const entry = events.filter(event => event.kind === 'enter' && event.leg === legIndex)
      .sort((a, b) => a.at - b.at)[0];
    const exit = events.filter(event => event.kind === 'leave' && event.leg === legIndex)
      .sort((a, b) => a.at - b.at)[0];
    if (entry && exit.at < entry.at) {
      const dispute = materializeDispute(state, record, batch.revision, null,
        'order-unknown', 'indeterminate', plan.legs[legIndex].reach, [entry, exit], state.lastAt) ??
        reopenIfDecided(state, record, batch.revision, null, 'order-unknown',
          plan.legs[legIndex].reach, [entry, exit], state.lastAt, batch.id);
      if (dispute) opened.push(dispute);
    }
  }
  for (const dispute of opened) notifyDispute(state, record, dispute);
  const summary = reconcileCase(state, record, batch.revision);
  const advisories = materializeAdvisories(state, record, summary, state.lastAt);
  include(state, actor, 'field-log-synced', {
    batch: batch.id, events: batch.events.length,
    disputes: opened.map(item => item.id), advisories: advisories.map(item => item.id),
  }, record);
  return {
    batch: batch.id, case: record.request.id, revision: batch.revision, duplicate: false,
    stored: batch.events.length, disputesOpened: opened, advisories, reconciliation: summary,
  };
}

export function adjudicateDispute(state: State, actor: string, disputeRef: string,
  decision: DisputeDecision, note?: string): FieldDispute {
  const dispute = state.fieldLog.disputes.find(item => item.id === disputeRef);
  requireCondition(dispute, 'missing-dispute', '找不到该现场争议', 404);
  const record = findCase(state, dispute.case);
  const plan = revisionPlan(record, dispute.revision);
  const reach = dispute.reach ?? plan.legs[0].reach;
  requireCondition(findReach(state.catalog, reach).custodian === actor,
    'actor-not-allowed', '只能由该路段的指定管理人裁定争议', 403);
  requireCondition(dispute.decision === undefined, 'dispute-decided', '该争议已经裁定，重复回传不再改变结论', 409);
  dispute.decision = decision;
  dispute.decidedAt = state.lastAt;
  dispute.decidedBy = actor;
  if (note !== undefined) dispute.note = note;
  include(state, actor, 'field-dispute-decided', {
    dispute: dispute.id, decision, note: dispute.note,
  }, record);
  broadcast(state, record, 'field-dispute-decided', dispute.id + ' ' + decision);
  const summary = reconcileCase(state, record, dispute.revision);
  materializeAdvisories(state, record, summary, state.lastAt);
  return dispute;
}

/** 现场仍有人时按最保守口径折算的实际在场人数。 */
export function offlinePresence(state: State, reach: string, except: string) {
  let people = 0;
  const details: { case: string; people: number; since: number }[] = [];
  for (const record of state.cases) {
    if (record.request.id === except) continue;
    const summary = reconcileCase(state, record);
    for (const occupancy of summary.present) {
      if (occupancy.reach !== reach) continue;
      people += occupancy.people;
      details.push({ case: record.request.id, people: occupancy.people, since: occupancy.since });
    }
  }
  return { people, details };
}

export function reconcileWindow(state: State, actor: string, window: Interval) {
  const role = principal(state.catalog, actor).role;
  requireCondition(role === 'dispatcher' || role === 'custodian',
    'actor-not-allowed', '核对入口只适用于调度员和管理人', 403);
  const cases = state.fieldLog.batches.reduce((ids, batch) => {
    ids.add(batch.case);
    return ids;
  }, new Set<string>());
  const summaries = [...cases].map(caseId => reconcileCase(state, findCase(state, caseId)))
    .filter(summary => summary.legs.some(leg =>
      (leg.entryAt !== null && leg.entryAt >= window.start && leg.entryAt < window.end) ||
      (leg.leftAt !== null && leg.leftAt >= window.start && leg.leftAt < window.end)) ||
      summary.disputes.some(item => item.openedAt >= window.start && item.openedAt < window.end));
  const disputes = state.fieldLog.disputes.filter(item =>
    item.openedAt >= window.start && item.openedAt < window.end &&
    (role === 'dispatcher' || findReach(state.catalog, item.reach ??
      findCase(state, item.case).plan.legs[0].reach).custodian === actor));
  return {
    at: state.lastAt, version: state.version, window,
    cases: summaries,
    disputes,
    advisories: state.fieldLog.advisories.filter(item =>
      item.notifiedAt >= window.start && item.notifiedAt < window.end),
  };
}
