import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { surveyServer } from '../src/service/http.js';
import { Ledger } from '../src/service/ledger.js';
import type { FieldBatch } from '../src/domain/fieldlog.js';
import { catalog, command, hold, issue, request } from './support.js';

test('HTTP exposes scoped offline packet, sync, adjudication and reconciliation views', async t => {
  const ledger = new Ledger(':memory:', catalog());
  const server = surveyServer(ledger);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    ledger.close();
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string, actor: string) => fetch(origin + path, { headers: { 'x-survey-actor': actor } });
  const post = (path: string, actor: string, body: unknown) => fetch(origin + path, {
    method: 'POST', headers: { 'x-survey-actor': actor, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const issued = issue(ledger, hold(ledger, request()));
  const packet = await get('/cases/Survey/packet', 'GuideA');
  assert.equal(packet.status, 200);
  const material = await packet.json() as { boundRevision: number; scope: string; permitDigest: string };
  assert.equal(material.scope, 'permit-revision');
  const batch: FieldBatch = {
    id: 'Net1', case: 'Survey', revision: material.boundRevision,
    permitDigest: material.permitDigest, terminal: 'GuideA',
    capturedFrom: 20, capturedTo: 40,
    events: [
      { id: 'e1', batch: 'Net1', terminal: 'GuideA', kind: 'enter', at: 20, by: 'GuideA', leg: 0 },
    ],
  };
  command(ledger, 'tick', 'Dispatch', 'clock', 30, {});
  const synced = await post('/commands', 'GuideA',
    { operation: 'sync', actor: 'GuideA', key: 'http-sync', at: 30, input: { batch } });
  assert.equal(synced.status, 200);
  const reconciliation = await get('/cases/Survey/field-reconciliation', 'CrewA');
  assert.equal(reconciliation.status, 200);
  const view = await reconciliation.json() as {
    revisions: Array<{ legs: Array<{ entered: boolean; status: string }> }>;
  };
  assert.equal(view.revisions[0].legs[0].entered, true);
  assert.equal(view.revisions[0].legs[0].status, 'admitted');
  // 无权限的队伍看不到他队核对结果
  assert.equal((await get('/cases/Survey/field-reconciliation', 'CrewB')).status, 403);
  // 调度台的核对窗口包含离线核对区
  const board = await get('/reconcile?start=20&end=40', 'Dispatch');
  assert.equal(board.status, 200);
  const boardBody = await board.json() as { field: { cases: unknown[] } };
  assert.equal(boardBody.field.cases.length, 1);
  // 管理人只能访问本人路段相关的核对
  assert.equal((await get('/reconcile?start=20&end=40', 'CrewA')).status, 403);
  const keeperBoard = await get('/reconcile?start=20&end=40', 'KeeperA');
  assert.equal(keeperBoard.status, 200);
  // 占用表反映离线在场（进入后尚未退出）
  const occupancy = await get('/reaches/Main/occupancy?start=30&end=36', 'KeeperA');
  const usage = await occupancy.json() as { uses: Array<{ id: string; underway: boolean }> };
  assert.ok(usage.uses.some(item => item.id === 'Survey' && item.underway));
  // 未知路由 404
  assert.equal((await get('/cases/Survey/field-reconciliation/extra', 'Dispatch')).status, 404);
});
