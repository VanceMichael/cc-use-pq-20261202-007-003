import assert from 'node:assert/strict';
import test from 'node:test';
import { Ledger } from '../src/service/ledger.js';
import type { FieldBatch, FieldEvent } from '../src/domain/fieldlog.js';
import { reconcileCase, offlinePresence } from '../src/workflow/offline.js';
import { caseReconciliation, fieldPacket, reconcile } from '../src/service/reconciliation.js';
import { occupancy, personalInbox, shiftRegister } from '../src/service/views.js';
import { catalog, command, expectCode, hold, issue, request } from './support.js';
import type { Case } from '../src/domain/model.js';

interface BatchDraft {
  id: string;
  terminal: string;
  events: Array<Record<string, unknown>>;
  from?: number;
  to?: number;
  revision?: number;
  digest?: string;
  caseId?: string;
}

function batch(ledger: Ledger, issued: { record: Case; receipt: { digest: string } }, draft: BatchDraft): FieldBatch {
  const record = ledger.snapshot().cases.find(item => item.request.id === (draft.caseId ?? issued.record.request.id))!;
  const revision = draft.revision ?? record.revision;
  const digest = draft.digest ??
    (revision === record.revision ? record.receipt?.digest :
      record.superseded.find(item => item.revision === revision)?.digest)!;
  const from = draft.from ?? record.plan.start;
  const to = draft.to ?? record.plan.end + 4;
  return {
    id: draft.id,
    case: draft.caseId ?? record.request.id,
    revision,
    permitDigest: digest,
    terminal: draft.terminal,
    capturedFrom: from,
    capturedTo: to,
    events: draft.events.map(event => {
      const built: FieldEvent = {
        id: event.id as string, batch: draft.id, terminal: draft.terminal,
        kind: event.kind as FieldEvent['kind'],
        at: event.at as number, by: (event.by ?? draft.terminal) as string,
      };
      if (event.leg !== undefined) built.leg = event.leg as number;
      if (event.observation) built.observation = event.observation as never;
      if (event.disposition) built.disposition = event.disposition as 'normal' | 'abort';
      if (event.note) built.note = event.note as string;
      return built;
    }),
  };
}

function sync(ledger: Ledger, actor: string, payload: FieldBatch, key?: string, at?: number) {
  const clock = at ?? Math.max(ledger.snapshot().lastAt, ...payload.events.map(event => event.at));
  const applied = command(ledger, 'sync', actor, key ?? 'sync-' + payload.id, clock, { batch: payload });
  return applied as typeof applied & {
    response: typeof applied.response & { result: { reconciliation: ReturnType<typeof reconcileCase> } };
  };
}

test('offline packet is scoped to one permit revision and cannot authorize other versions or reaches', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    const packet = fieldPacket(ledger.snapshot(), 'GuideA', 'Survey');
    assert.equal(packet.scope, 'permit-revision');
    assert.equal(packet.boundRevision, 1);
    assert.ok(packet.packetDigest);
    assert.equal(packet.permitDigest, issued.receipt.digest);
    expectCode(() => fieldPacket(ledger.snapshot(), 'CrewB', 'Survey'), 'actor-not-allowed');
    const wrong = batch(ledger, issued, {
      id: 'Bad', terminal: 'GuideA', revision: 2, digest: 'a'.repeat(64),
      events: [{ id: 'e1', kind: 'enter', at: 20, leg: 0 }],
    });
    expectCode(() => sync(ledger, 'GuideA', wrong), 'stale-revision');
    const stale = structuredClone(batch(ledger, issued, {
      id: 'BadDigest', terminal: 'GuideA',
      events: [{ id: 'e1', kind: 'enter', at: 20, leg: 0 }],
    }));
    stale.permitDigest = 'b'.repeat(64);
    expectCode(() => sync(ledger, 'GuideA', stale), 'wrong-receipt');
    const outside = batch(ledger, issued, {
      id: 'Outside', terminal: 'GuideA',
      events: [{ id: 'e1', kind: 'enter', at: 20, leg: 5 }],
    });
    expectCode(() => sync(ledger, 'GuideA', outside), 'out-of-scope-leg');
  } finally {
    ledger.close();
  }
});

test('matching offline entry and exit are adopted while closure-time entry is disputed for the custodian', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    command(ledger, 'announce', 'KeeperA', 'close', 21,
      { id: 'Wet', reach: 'Main', start: 21, end: 29, reason: '坡面临时封闭' });
    const first = batch(ledger, issued, {
      id: 'T1', terminal: 'GuideA',
      events: [
        { id: 'e1', kind: 'enter', at: 20, leg: 0 },
        { id: 'e2', kind: 'leave', at: 26, leg: 0 },
      ],
    });
    const result = sync(ledger, 'GuideA', first);
    const summary = result.response.result.reconciliation as ReturnType<typeof reconcileCase>;
    assert.equal(summary.legs[0].status, 'admitted');
    assert.equal(summary.legs[0].entered, true);
    assert.equal(summary.legs[0].disposition, 'closed-while-inside');
    // 另一台终端在封闭生效后仍尝试进入同一封闭路段：单独构成封闭后入场争议
    const second = batch(ledger, issued, {
      id: 'T2', terminal: 'CrewA', to: 30,
      events: [{ id: 'e3', kind: 'enter', at: 22, leg: 0, by: 'CrewA' }],
    });
    sync(ledger, 'GuideA', second, 'sync-T2');
    const updated = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(updated.legs[0].status, 'attempted-after-closure');
    const disputeId = updated.legs[0].dispute!;
    const dispute = updated.disputes.find(item => item.id === disputeId)!;
    assert.equal(dispute.kind, 'post-closure-attempt');
    assert.equal(dispute.status, 'attempted-after-closure');
    const inbox = personalInbox(ledger.snapshot(), 'KeeperA', 0, 100, true);
    assert.ok(inbox.items.some(item => item.kind === 'field-dispute'));
    expectCode(() => command(ledger, 'adjudicate', 'KeeperB', 'wrong-keeper',
      ledger.snapshot().lastAt + 1,
      { dispute: disputeId, decision: 'reject', note: '非本人路段' }), 'actor-not-allowed');
    const rulingAt = ledger.snapshot().lastAt + 1;
    const decided = command(ledger, 'adjudicate', 'KeeperA', 'ruling', rulingAt,
      { dispute: disputeId, decision: 'reject', note: '封闭后未放行' });
    assert.equal((decided.response.result as { decision: string }).decision, 'reject');
    const after = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(after.legs[0].entered, true);
    assert.equal(after.legs[0].leftAt, 26);
    // 同批次编号重复回传被拒绝；同事件经新批次重传不改变已裁定结论
    expectCode(() => sync(ledger, 'GuideA', first, 'sync-T1-repeat'), 'duplicate-batch');
    const retransmit = structuredClone(first);
    retransmit.id = 'T1b';
    retransmit.events = first.events.map(event => ({ ...event, batch: 'T1b' }));
    sync(ledger, 'GuideA', retransmit, 'sync-T1b');
    const again = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(again.legs[0].leftAt, 26);
    expectCode(() => command(ledger, 'adjudicate', 'KeeperA', 'ruling-again',
      ledger.snapshot().lastAt + 1,
      { dispute: disputeId, decision: 'accept' }), 'dispute-decided');
  } finally {
    ledger.close();
  }
});

test('multiple terminals may retransmit shared events and conflicting times become custodian disputes', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'A1', terminal: 'GuideA',
      events: [
        { id: 'a-enter', kind: 'enter', at: 20, leg: 0 },
        { id: 'a-leave', kind: 'leave', at: 25, leg: 0 },
      ],
    }));
    sync(ledger, 'CrewA', batch(ledger, issued, {
      id: 'B1', terminal: 'CrewA',
      events: [
        { id: 'a-enter', kind: 'enter', at: 20, leg: 0 },
        { id: 'b-enter', kind: 'enter', at: 21, leg: 0, by: 'CrewA' },
        { id: 'a-leave', kind: 'leave', at: 25, leg: 0 },
      ],
    }));
    const summary = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    const leg = summary.legs[0];
    assert.equal(leg.status, 'indeterminate');
    assert.equal(leg.entered, false);
    assert.equal(leg.present, true);
    const dispute = summary.disputes.find(item => item.kind === 'conflicting-entry')!;
    assert.deepEqual(dispute.evidence.sort(), ['A1/a-enter', 'B1/a-enter', 'B1/b-enter']);
    command(ledger, 'adjudicate', 'KeeperA', 'accept-entry', ledger.snapshot().lastAt + 1,
      { dispute: dispute.id, decision: 'accept', note: '核对纸面通知，20 分入场属实' });
    const accepted = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(accepted.legs[0].entered, true);
    assert.equal(accepted.legs[0].entryAt, 20);
    assert.equal(accepted.legs[0].leftAt, 25);
  } finally {
    ledger.close();
  }
});

test('conservative offline presence holds capacity and warns later permits without rewriting their vouchers', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const first = issue(ledger, hold(ledger));
    const next = issue(ledger,
      hold(ledger, request({ id: 'Next', party: 2, earliest: 50, deadline: 110 }), 'CrewB', 3), 3);
    assert.equal(next.record.plan.legs[0].reach, 'Main');
    assert.ok(next.record.plan.start >= 50);
    command(ledger, 'tick', 'Dispatch', 'now-40', 40, {});
    sync(ledger, 'GuideA', batch(ledger, first, {
      id: 'Late', terminal: 'GuideA', from: 20, to: 42,
      events: [{ id: 'late-enter', kind: 'enter', at: 38, leg: 0 }],
    }));
    const bands = occupancy(ledger.snapshot(), 'KeeperA', 'Main', 40, 46);
    assert.ok(bands.bands.every(band => band.present === 4));
    assert.deepEqual(bands.uses.filter(use => use.underway).map(use => [use.id, use.people]),
      [['Survey', 4]]);
    assert.equal(offlinePresence(ledger.snapshot(), 'Main', 'Next').people, 4);
    const inbox = personalInbox(ledger.snapshot(), 'CrewB', 0, 100, true);
    assert.ok(inbox.items.some(item => item.kind === 'permit-impact'));
    const view = caseReconciliation(ledger.snapshot(), 'Dispatch', 'Next');
    assert.equal(view.advisories[0].source, 'Survey');
    assert.equal(view.advisories[0].reach, 'Main');
    // 另一队已办完的凭证保持原样，不被离线回传撤销
    const untouched = ledger.snapshot().cases.find(item => item.request.id === 'Next')!;
    assert.equal(untouched.receipt?.digest, next.record.receipt?.digest);
    assert.equal(untouched.phase, 'issued');
  } finally {
    ledger.close();
  }
});

test('independent observation facts are adopted but unsupported visits stay pending', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    const refs = [{ media: 'image' as const, sha256: 'a'.repeat(64), label: '现场照片' }];
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'Obs', terminal: 'GuideA',
      events: [
        { id: 'e1', kind: 'enter', at: 20, leg: 0 },
        { id: 'e2', kind: 'leave', at: 25, leg: 0 },
        {
          id: 'o1', kind: 'observe', at: 24,
          observation: {
            post: 'Stone', visit: 1, category: 'condition', severity: 'urgent',
            note: '石碑平台护栏有松动痕迹，已拍照', refs,
          },
        },
        {
          id: 'o2', kind: 'observe', at: 30,
          observation: {
            post: 'Bank', visit: 2, category: 'marker', severity: 'routine',
            note: '出口标记褪色，下次补漆', refs: [],
          },
        },
      ],
    }));
    const summary = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.deepEqual(summary.observations.map(item => [item.event, item.adopted]),
      [['o1', true], ['o2', false]]);
    assert.ok(summary.observations[1].reason);
  } finally {
    ledger.close();
  }
});

test('unmatched exits and inverted ordering produce indeterminate disputes', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    // 第一段：先退后入，先后证据无法确定
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'Odd', terminal: 'GuideA',
      events: [
        { id: 'leave-only', kind: 'leave', at: 24, leg: 0 },
        { id: 'enter-late', kind: 'enter', at: 26, leg: 0 },
      ],
    }));
    // 第二段：只有退出没有任何入场记录
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'Orphan', terminal: 'GuideA',
      events: [{ id: 'leave-two', kind: 'leave', at: 30, leg: 1 }],
    }), 'sync-Orphan');
    const summary = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    const kinds = summary.disputes.map(item => item.kind).sort();
    assert.deepEqual(kinds, ['order-unknown', 'unmatched-exit']);
    assert.ok(summary.disputes.every(item => item.status === 'indeterminate'));
    const board = reconcile(ledger.snapshot(), 'KeeperA', 20, 40);
    assert.ok(board.findings.some(item => item.kind === 'field-dispute'));
  } finally {
    ledger.close();
  }
});

test('adjudicated conclusions survive identical retransmission but new conflicting evidence reopens a dispute', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'A1', terminal: 'GuideA',
      events: [{ id: 'a-enter', kind: 'enter', at: 20, leg: 0 }],
    }));
    sync(ledger, 'CrewA', batch(ledger, issued, {
      id: 'B1', terminal: 'CrewA',
      events: [{ id: 'b-enter', kind: 'enter', at: 21, leg: 0, by: 'CrewA' }],
    }));
    const first = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]).disputes
      .find(item => item.kind === 'conflicting-entry')!;
    command(ledger, 'adjudicate', 'KeeperA', 'rule', ledger.snapshot().lastAt + 1,
      { dispute: first.id, decision: 'accept', note: '20 分入场' });
    const settled = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(settled.legs[0].entered, true);
    // 相同事件经新批次重传：结论不变，也不产生新争议
    const repeat = batch(ledger, issued, {
      id: 'A2', terminal: 'GuideA',
      events: [{ id: 'a-enter', kind: 'enter', at: 20, leg: 0 }],
    });
    sync(ledger, 'GuideA', repeat, 'sync-A2');
    const unchanged = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.equal(unchanged.legs[0].entered, true);
    assert.equal(unchanged.legs[0].entryAt, 20);
    assert.equal(unchanged.disputes.filter(item => item.kind === 'renewed-conflict').length, 0);
    // 新的冲突时间到达：另开待裁定争议，已采纳事实保留
    sync(ledger, 'CrewA', batch(ledger, issued, {
      id: 'C1', terminal: 'CrewA',
      events: [{ id: 'c-enter', kind: 'enter', at: 23, leg: 0, by: 'CrewA' }],
    }), 'sync-C1');
    const reopened = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    const renewed = reopened.disputes.find(item => item.kind === 'renewed-conflict')!;
    assert.ok(renewed);
    assert.equal(renewed.decision, undefined);
    assert.equal(reopened.legs[0].entered, true);
    assert.equal(reopened.legs[0].entryAt, 20);
    assert.equal(reopened.legs[0].status, 'indeterminate');
  } finally {
    ledger.close();
  }
});

test('offline finish records the handoff, and shift register shows adopted facts and open disputes', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'Done', terminal: 'GuideA', to: 36,
      events: [
        { id: 'e1', kind: 'enter', at: 20, leg: 0 },
        { id: 'e2', kind: 'leave', at: 25, leg: 0 },
        { id: 'e3', kind: 'enter', at: 25, leg: 1 },
        { id: 'e4', kind: 'leave', at: 32, leg: 1 },
        { id: 'f1', kind: 'finish', at: 33, disposition: 'normal' },
      ],
    }));
    const summary = reconcileCase(ledger.snapshot(), ledger.snapshot().cases[0]);
    assert.deepEqual(summary.handoff, { at: 33, disposition: 'normal', note: null, blocked: false });
    const shift = shiftRegister(ledger.snapshot(), 'Dispatch', 20, 40);
    assert.equal(shift.fieldReconciliation[0].case, 'Survey');
    assert.equal(shift.fieldReconciliation[0].legs.filter(leg => leg.entered).length, 2);
    assert.ok(Array.isArray(shift.openDisputes));
    assert.match(shift.digest, /^[a-f\d]{64}$/);
    // 调度台的在线台账未被离线事件改写
    assert.equal(ledger.snapshot().cases[0].travel.crossings.length, 0);
  } finally {
    ledger.close();
  }
});

test('sync rejects foreign actors, future events, and keeps failed commands out of the ledger', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    const before = ledger.snapshot().version;
    expectCode(() => sync(ledger, 'CrewB', batch(ledger, issued, {
      id: 'Foreign', terminal: 'CrewB',
      events: [{ id: 'e1', kind: 'enter', at: 20, leg: 0 }],
    })), 'actor-not-allowed');
    expectCode(() => sync(ledger, 'GuideA', batch(ledger, issued, {
      id: 'Future', terminal: 'GuideA', to: 999,
      events: [{ id: 'e1', kind: 'enter', at: 999, leg: 0 }],
    }), undefined, ledger.snapshot().lastAt), 'future-event');
    assert.equal(ledger.snapshot().version, before);
    assert.equal(ledger.snapshot().fieldLog.events.length, 0);
    // 同操作键重放返回同一回执，不重复入账
    const payload = batch(ledger, issued, {
      id: 'Once', terminal: 'GuideA',
      events: [{ id: 'e1', kind: 'enter', at: 20, leg: 0 }],
    });
    const first = sync(ledger, 'GuideA', payload, 'fixed-key');
    const replay = sync(ledger, 'GuideA', payload, 'fixed-key');
    assert.equal(first.replayed, false);
    assert.equal(replay.replayed, true);
    assert.equal(ledger.snapshot().fieldLog.events.length, 1);
  } finally {
    ledger.close();
  }
});

test('events stay bound to the revision that signed them, even after a later re-permit', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger));
    command(ledger, 'announce', 'KeeperA', 'close', 10,
      { id: 'Wet', reach: 'Main', start: 15, end: 40, reason: '临时封闭' });
    const rebooked = command(ledger, 'recover', 'Dispatch', 'replan', 11,
      { case: 'Survey', revision: 1, expiresIn: 20 }).response.result as Case;
    assert.equal(rebooked.revision, 2);
    // 旧版本凭证下记录的离线出入仍按旧路线核对
    const old = batch(ledger, issued, {
      id: 'OldLog', terminal: 'GuideA', revision: 1,
      events: [
        { id: 'e1', kind: 'enter', at: 20, leg: 0 },
        { id: 'e2', kind: 'leave', at: 25, leg: 0 },
      ],
    });
    const result = sync(ledger, 'GuideA', old);
    const summary = result.response.result.reconciliation as ReturnType<typeof reconcileCase>;
    assert.equal(summary.revision, 1);
    assert.equal(summary.legs[0].reach, 'Main');
    const view = caseReconciliation(ledger.snapshot(), 'Dispatch', 'Survey');
    assert.deepEqual(view.revisions.map(item => item.revision), [1]);
    assert.equal(view.currentRevision, 2);
    // 旧凭证不能登记本版本路线之外的路段序号
    const stray = batch(ledger, issued, {
      id: 'Stray', terminal: 'GuideA', revision: 1,
      events: [{ id: 'x', kind: 'enter', at: 20, leg: 7 }],
    });
    expectCode(() => sync(ledger, 'GuideA', stray), 'out-of-scope-leg');
  } finally {
    ledger.close();
  }
});
