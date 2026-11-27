import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshService, replayedService, at } from './helpers.mjs';
import { ErrorCode } from '../src/errors.mjs';

test('离线签发受柜台额度与票根限额双重约束', async () => {
  const { service } = await freshService();
  // L-38 的 D-C 预算 2100 已被 g-79 全部锁定，再签必超柜台额度。
  await assert.rejects(
    service.issueOffline({
      counterId: 'L-38', ticketId: 'T2', saleId: 'S200',
      limits: { 'D-C': 100 }, atMs: at('12:30'),
    }),
    (err) => err.code === ErrorCode.QUOTA_EXCEEDED,
  );
});

test('柜台没有配置该权益额度时拒绝签发', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.issueOffline({
      counterId: 'L-38', ticketId: 'T2', saleId: 'S201',
      limits: { 'D-P': 100 }, atMs: at('12:30'),
    }),
    (err) => err.code === ErrorCode.QUOTA_EXCEEDED,
  );
});

test('已显式作废的凭据，设备重连后报回被拒绝且不占用预算', async () => {
  const { service } = await freshService();
  const before = service.sponsorView('D-C').total.spentCents;
  await service.voidOfflineCredential({ counterId: 'L-38', key: 'g-79', atMs: at('12:00') });
  await assert.rejects(
    service.reportOfflineReceipt(
      'L-38',
      { id: 'R15b', sale: 'S79', transactionKey: 'g-79', kinds: ['D-C'] },
      { atMs: at('12:30'), items: [{ id: 'meal-2', kind: 'food', cents: 3800 }] },
    ),
    (err) => err.code === ErrorCode.CREDENTIAL_VOID,
  );
  assert.equal(service.sponsorView('D-C').total.spentCents, before);
  // 作废释放了票根占用与专项预留。
  assert.equal(service.accounts.get('T2', 'D-C').heldCents, 0);
});

test('未知凭据报回失败而不是用其他资料替代', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.reportOfflineReceipt(
      'L-38',
      { id: 'RX', sale: 'S??', transactionKey: 'g-unknown', kinds: ['D-C'] },
      { atMs: at('12:30'), items: [{ id: 'm', kind: 'food', cents: 1000 }] },
    ),
    (err) => err.code === ErrorCode.CREDENTIAL_UNKNOWN,
  );
});

test('额度收回：剩余预算回到在线池，已授权未回报部分继续保留负担', async () => {
  const { service } = await freshService();
  const before = service.sponsorView('D-C').total;
  // 在 15:45 收回，留窗口让 15:30 的合法使用回报。
  const snapshot = await service.reclaimCounter('L-38', at('15:45'));
  assert.equal(snapshot.reclaimed, true);
  const after = service.sponsorView('D-C').total;
  // L-38 预算 2100 全部被 g-79 授权占用，没有“未授权剩余”，故在线可用不变。
  assert.equal(after.onlineAvailableCents, before.onlineAvailableCents);
  // 收回后不能新签发。
  await assert.rejects(
    service.issueOffline({
      counterId: 'L-38', ticketId: 'T2', saleId: 'S202',
      limits: { 'D-C': 1 }, atMs: at('15:46'),
    }),
    (err) => err.code === ErrorCode.QUOTA_RECLAIMED,
  );
  // 收回前已授权、在有效期内发生的使用仍可回报。
  const view = await service.reportOfflineReceipt(
    'L-38',
    { id: 'R15c', sale: 'S79', transactionKey: 'g-79', kinds: ['D-C'] },
    { atMs: at('15:30'), items: [{ id: 'meal-2', kind: 'food', cents: 3800 }] },
  );
  assert.equal(view.status, 'captured');
});

test('额度收回之后发生的离线使用不再可兑现', async () => {
  const { service } = await freshService();
  await service.reclaimCounter('L-38', at('15:45'));
  await assert.rejects(
    service.reportOfflineReceipt(
      'L-38',
      { id: 'R15d', sale: 'S79', transactionKey: 'g-79', kinds: ['D-C'] },
      { atMs: at('15:46'), items: [{ id: 'meal-2', kind: 'food', cents: 3800 }] },
    ),
    (err) => err.code === ErrorCode.QUOTA_RECLAIMED,
  );
});

test('晚回报不挤占在线预算：离线专项预留独立，在线消费与离线券各自成立', async () => {
  const { service } = await freshService();
  // D-Z 没有任何离线专项预留，全部 cap 可供在线；T2 未被误读冻结（入场退款保留资格）。
  const dzCap = service.catalog.get('D-Z').capCents;
  const { sale } = await service.authorizeOnline({
    ticketId: 'T2', merchantId: 'shop-online', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-Z'],
    items: [{ id: 'm', kind: 'food', cents: 5000 }],
  });
  assert.equal(sale.status, 'authorized');
  // 门店首次使用时预算上限即活动 cap，授权后在线可用按票根限额减少。
  assert.equal(
    service.sponsorView('D-Z').total.onlineAvailableCents,
    dzCap - 2700,
  );
  // 离线晚回报仍按 D-C 专项额度核销成功，不受在线消费影响。
  const view = await service.reportOfflineReceipt(
    'L-38',
    { id: 'R15e', sale: 'S79', transactionKey: 'g-79', kinds: ['D-C'] },
    { atMs: at('12:30'), items: [{ id: 'meal-2', kind: 'food', cents: 3800 }] },
  );
  assert.equal(view.selfPayCents, 1700);
});

test('窗口结束后仍未回报的授权退出专项预留并释放票根占用', async () => {
  const { service } = await freshService();
  const account = service.accounts.get('T2', 'D-C');
  assert.equal(account.heldCents, 2100);
  await service.expireCounter('L-38');
  assert.equal(account.heldCents, 0);
  assert.equal(service.counters.get('L-38').grants.get('g-79').status, 'rejected');
});

test('完整资料重放：R-8/R-15/R-31 的核销与退货金额正确', async () => {
  const { service, receipts } = await replayedService();
  assert.equal(receipts.length, 3);
  const s77 = service.sales.get('S77');
  assert.equal(s77.selfPayCents(), 4600); // 退货后自付回升
  assert.equal(s77.returnedSponsorCents, 1050);
  const s79 = service.sales.get('S79');
  assert.equal(s79.capturedSponsorCents, 2100);
});
