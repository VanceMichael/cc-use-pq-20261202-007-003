import { array, choose, fields, id, int, obj, string, unique } from './input.js';
import type { EvidenceRef } from './evidence.js';
import { requireCondition } from './model.js';

export type FieldEventKind = 'enter' | 'leave' | 'observe' | 'finish';
export type EntryStatus =
  | 'admitted'
  | 'entered-before-closure'
  | 'attempted-after-closure'
  | 'indeterminate';
export type DisputeKind =
  | 'conflicting-entry'
  | 'conflicting-exit'
  | 'order-unknown'
  | 'post-closure-attempt'
  | 'unmatched-exit'
  | 'renewed-conflict';
export type DisputeDecision = 'accept' | 'reject';

export interface ObservationDraft {
  post: string;
  visit: number;
  category: 'condition' | 'access' | 'marker';
  severity: 'routine' | 'follow-up' | 'urgent';
  note: string;
  refs: EvidenceRef[];
}

export interface FieldEvent {
  id: string;
  batch: string;
  terminal: string;
  kind: FieldEventKind;
  at: number;
  by: string;
  leg?: number;
  observation?: ObservationDraft;
  disposition?: 'normal' | 'abort';
  note?: string;
}

export interface FieldBatch {
  id: string;
  case: string;
  revision: number;
  permitDigest: string;
  terminal: string;
  capturedFrom: number;
  capturedTo: number;
  events: FieldEvent[];
}

export type FieldBatchHeader = Omit<FieldBatch, 'events'>;

export interface FieldDispute {
  id: string;
  case: string;
  revision: number;
  leg: number | null;
  kind: DisputeKind;
  reach: string | null;
  status: EntryStatus;
  evidence: string[];
  openedAt: number;
  decidedAt?: number;
  decision?: DisputeDecision;
  decidedBy?: string;
  note?: string;
}

export interface FieldAdvisory {
  id: string;
  case: string;
  revision: number;
  reach: string;
  leg: number;
  source: string;
  notifiedAt: number;
}

export interface FieldLog {
  batches: FieldBatchHeader[];
  events: FieldEvent[];
  disputes: FieldDispute[];
  advisories: FieldAdvisory[];
}

export function emptyFieldLog(): FieldLog {
  return { batches: [], events: [], disputes: [], advisories: [] };
}

const travelKinds: FieldEventKind[] = ['enter', 'leave', 'observe', 'finish'];

function evidenceRef(raw: unknown, path: string): EvidenceRef {
  const item = obj(raw, path);
  fields(item, ['label', 'sha256', 'media'], path);
  const digest = string(item.sha256, path + '.sha256', 64, 64);
  requireCondition(/^[a-f0-9]{64}$/.test(digest), 'invalid-digest', path + ' 未提供合格的材料指纹', 400);
  return {
    sha256: digest,
    label: string(item.label, path + '.label', 1, 100),
    media: choose(item.media, ['image', 'note', 'diagram'], path + '.media'),
  };
}

function draft(raw: unknown, path: string): ObservationDraft {
  const data = obj(raw, path);
  fields(data, ['post', 'visit', 'category', 'severity', 'note', 'refs'], path);
  return {
    post: id(data.post, path + '.post'),
    visit: int(data.visit, path + '.visit', 0, 360),
    category: choose(data.category, ['condition', 'access', 'marker'], path + '.category'),
    severity: choose(data.severity, ['routine', 'follow-up', 'urgent'], path + '.severity'),
    note: string(data.note, path + '.note', 3, 1500),
    refs: unique(array(data.refs ?? [], path + '.refs', 0, 12, evidenceRef),
      item => item.sha256, path + '.refs'),
  };
}

function readEvent(raw: unknown, batch: FieldBatchHeader, path: string): FieldEvent {
  const data = obj(raw, path);
  const kind = choose(data.kind, travelKinds, path + '.kind');
  const allowed = ['id', 'kind', 'at', 'by', 'batch', 'terminal',
    ...(kind === 'enter' || kind === 'leave' ? ['leg'] : []),
    ...(kind === 'observe' ? ['observation'] : []),
    ...(kind === 'finish' ? ['disposition', 'note'] : [])];
  fields(data, allowed, path);
  if (data.batch !== undefined) {
    requireCondition(data.batch === batch.id, 'batch-mismatch', path + ' 不属于该离线批次', 422);
  }
  if (data.terminal !== undefined) {
    requireCondition(data.terminal === batch.terminal, 'terminal-mismatch', path + ' 的终端与批次不一致', 422);
  }
  const event: FieldEvent = {
    id: id(data.id, path + '.id'),
    batch: batch.id,
    terminal: batch.terminal,
    kind,
    at: int(data.at, path + '.at'),
    by: id(data.by, path + '.by'),
  };
  if (kind === 'enter' || kind === 'leave') event.leg = int(data.leg, path + '.leg', 0, 360);
  if (kind === 'observe') event.observation = draft(data.observation, path + '.observation');
  if (kind === 'finish') {
    event.disposition = choose<FieldEvent['disposition'] & string>(
      data.disposition, ['normal', 'abort'], path + '.disposition');
    if (data.note !== undefined) event.note = string(data.note, path + '.note', 1, 500);
  }
  return event;
}

export function readFieldBatch(raw: unknown): FieldBatch {
  const data = obj(raw, 'batch');
  fields(data, ['id', 'case', 'revision', 'permitDigest', 'terminal', 'capturedFrom', 'capturedTo', 'events'], 'batch');
  const digest = string(data.permitDigest, 'permitDigest', 64, 64);
  requireCondition(/^[0-9a-f]{64}$/.test(digest), 'invalid-digest', '现场凭证指纹格式错误', 400);
  const batch: FieldBatchHeader = {
    id: id(data.id, 'batch.id'),
    case: id(data.case, 'batch.case'),
    revision: int(data.revision, 'batch.revision', 1),
    permitDigest: digest,
    terminal: id(data.terminal, 'batch.terminal'),
    capturedFrom: int(data.capturedFrom, 'batch.capturedFrom'),
    capturedTo: int(data.capturedTo, 'batch.capturedTo'),
  };
  requireCondition(batch.capturedFrom <= batch.capturedTo,
    'invalid-number', '采集窗口的起点不能晚于终点', 400);
  const events = unique(array(data.events, 'batch.events', 1, 100,
    (item, label) => readEvent(item, batch, label)), item => item.id, 'batch.events', false);
  const seen = new Set<string>();
  for (const event of events) {
    requireCondition(event.at >= batch.capturedFrom && event.at <= batch.capturedTo,
      'event-outside-window', '事件 ' + event.id + ' 不在离线采集窗口内', 422);
    const signature = event.kind + '|' + (event.leg ?? '') + '|' + event.at + '|' + event.by;
    requireCondition(!seen.has(signature), 'duplicate-item',
      '批次内存在完全相同的事件记载 ' + event.id, 400);
    seen.add(signature);
  }
  return { ...batch, events };
}
