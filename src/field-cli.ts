import { writeFileSync } from 'node:fs';
import { id, int } from './domain/input.js';
import { readFieldBatch } from './domain/fieldlog.js';
import { requireCondition } from './domain/model.js';
import { loadInput, surveyConfiguration } from './service/config.js';
import { Ledger } from './service/ledger.js';
import { portableCloseout, verifyCompletion } from './service/evidence-export.js';
import { shiftRegister } from './service/views.js';
import { fieldPacket } from './service/reconciliation.js';
import { eventsFor, revisionPlan } from './workflow/offline.js';
import { fingerprint } from './workflow/journal.js';

type Handler = (ledger: Ledger, args: string[]) => unknown;
const operations: Record<string, { count: number; usage: string; run: Handler }> = {
  command: {
    count: 1, usage: 'command <command.json>',
    run: (ledger, [file]) => ledger.dispatch(loadInput(file)),
  },
  packet: {
    count: 2, usage: 'packet <actor> <case>',
    run: (ledger, [actor, key]) => fieldPacket(ledger.snapshot(), id(actor, 'actor'), key),
  },
  'packet-export': {
    count: 4, usage: 'packet-export <actor> <case> <terminal> <output.json>',
    run: (ledger, [actor, key, terminal, file]) => {
      const state = ledger.snapshot();
      const packet = fieldPacket(state, id(actor, 'actor'), key);
      requireCondition(packet.permitDigest, 'wrong-phase', '该许可尚未签发，不能导出离线材料', 409);
      const terminalId = id(terminal, 'terminal');
      const material = {
        schema: 1,
        packet,
        terminal: terminalId,
        bound: { case: packet.case, revision: packet.boundRevision, permitDigest: packet.permitDigest },
        capturedFrom: packet.window.start,
        capturedTo: packet.window.end,
        note: '离线材料仅限本许可版本与列出的路段，不授权跨版本或追加路段',
      };
      const document = { ...material, materialDigest: fingerprint(material) };
      writeFileSync(file, JSON.stringify(document, null, 2) + '\n', { flag: 'wx' });
      return { output: file, sha256: document.materialDigest, terminal: terminalId };
    },
  },
  log: {
    count: 4, usage: 'log <packet.json> <terminal> <events.json> <output.json>',
    run: (ledger, [packetFile, terminal, eventsFile, file]) => {
      const packetRoot = loadInput(packetFile) as Record<string, unknown>;
      const packet = packetRoot.packet as Record<string, unknown> | undefined;
      requireCondition(packetRoot && packet && typeof packetRoot.bound === 'object',
        'bad-export', '离线材料包格式不完整', 400);
      const bound = packetRoot.bound as Record<string, unknown>;
      const terminalId = id(terminal, 'terminal');
      requireCondition(packetRoot.terminal === terminalId,
        'terminal-mismatch', '该材料包绑定了另一台终端', 403);
      requireCondition(typeof bound.case === 'string', 'bad-export', '材料包缺少绑定的申请编号', 400);
      const events = loadInput(eventsFile);
      requireCondition(Array.isArray(events), 'invalid-array', 'events 应为事件数组', 400);
      const batchId = id(bound.case + '-' + terminalId, 'batch.id');
      const batch = readFieldBatch({
        id: batchId,
        case: bound.case,
        revision: bound.revision,
        permitDigest: bound.permitDigest,
        terminal: terminalId,
        capturedFrom: packetRoot.capturedFrom,
        capturedTo: packetRoot.capturedTo,
        events,
      });
      const scoped = new Set((packet.legs as Array<{ index: number }>).map(leg => leg.index));
      const posts = new Set([
        ...(packet.legs as Array<{ from: string }>).map(leg => leg.from),
        ...(packet.legs as Array<{ to: string }>).map(leg => leg.to),
      ]);
      for (const event of batch.events) {
        if (event.leg !== undefined) {
          requireCondition(scoped.has(event.leg), 'out-of-scope-leg',
            '事件 ' + event.id + ' 引用了材料包之外的路段', 422);
        }
        if (event.observation) {
          requireCondition(posts.has(event.observation.post), 'out-of-scope-post',
            '事件 ' + event.id + ' 引用了材料包之外的站点', 422);
        }
      }
      const document = { schema: 1, batch, batchDigest: fingerprint(batch) };
      writeFileSync(file, JSON.stringify(document, null, 2) + '\n', { flag: 'wx' });
      return { output: file, sha256: document.batchDigest, events: batch.events.length };
    },
  },
  'verify-batch': {
    count: 1, usage: 'verify-batch <batch.json>',
    run: (ledger, [file]) => {
      const root = loadInput(file) as Record<string, unknown>;
      const batch = readFieldBatch(root.batch ?? root);
      const digest = fingerprint(batch);
      const claimed = root.batchDigest;
      return {
        valid: claimed === undefined || claimed === digest,
        batch: batch.id, case: batch.case, revision: batch.revision,
        events: batch.events.length, digest, claimed: claimed ?? null,
      };
    },
  },
  sync: {
    count: 3, usage: 'sync <actor> <batch.json> <key>',
    run: (ledger, [actor, file, key]) => {
      const root = loadInput(file) as Record<string, unknown>;
      const batch = readFieldBatch(root.batch ?? root);
      return ledger.dispatch({
        operation: 'sync', actor: id(actor, 'actor'), key: id(key, 'key'),
        at: ledger.snapshot().lastAt, input: { batch },
      });
    },
  },
  closeout: {
    count: 3, usage: 'closeout <actor> <case> <output.json>',
    run: (ledger, [actor, key, file]) => {
      const result = portableCloseout(ledger.snapshot(), id(actor, 'actor'), key);
      writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
      return { output: file, sha256: result.closeout.issueDigest };
    },
  },
  shift: {
    count: 3, usage: 'shift <actor> <start> <end>',
    run: (ledger, [actor, start, end]) => shiftRegister(ledger.snapshot(),
      id(actor, 'actor'), minute(start), minute(end)),
  },
  'case-events': {
    count: 3, usage: 'case-events <actor> <case> <revision>',
    run: (ledger, [actor, key, revision]) => {
      const state = ledger.snapshot();
      const record = state.cases.find(item => item.request.id === id(key, 'case'));
      requireCondition(record, 'missing-case', '找不到该踏勘申请', 404);
      const rev = int(Number(revision), 'revision', 1);
      revisionPlan(record, rev);
      return { case: record.request.id, revision: rev, events: eventsFor(state, record.request.id, rev) };
    },
  },
};

function minute(raw: string) {
  requireCondition(/^\d+$/.test(raw), 'invalid-time', '时间应为非负整数分钟', 400);
  return int(Number(raw), 'minute');
}

function main(args: string[]) {
  const [name, ...values] = args;
  if (name === undefined || name === '--help') {
    const commands = Object.values(operations).map(item => '  ' + item.usage);
    console.log(['用法 npm run field -- <命令>，通过 SURVEY_DB 选择已有台账',
      ...commands, '  verify <closeout.json>'].join('\n'));
    return;
  }
  if (name === 'verify') {
    requireCondition(values.length === 1, 'bad-command', 'verify 需要一个文件', 400);
    const result = verifyCompletion(loadInput(values[0]));
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 2;
    return;
  }
  const selected = Object.hasOwn(operations, name) ? operations[name] : undefined;
  requireCondition(selected && selected.count === values.length,
    'bad-command', '未知命令或参数数量错误，请查看 --help', 400);
  const settings = surveyConfiguration(process.env);
  requireCondition(settings.db !== ':memory:', 'missing-db', '请用 SURVEY_DB 指定持久台账', 400);
  const ledger = new Ledger(settings.db, settings.catalog);
  try {
    console.log(JSON.stringify(selected.run(ledger, values), null, 2));
  } finally {
    ledger.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
