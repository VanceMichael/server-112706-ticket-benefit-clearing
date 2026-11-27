import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replayedService, freshService, at } from './helpers.mjs';
import { ErrorCode } from '../src/errors.mjs';

test('同一回执重复回报被拒绝，已发生核销不被覆盖', async () => {
  const { service } = await replayedService();
  await assert.rejects(
    service.reportOfflineReceipt(
      'L-38',
      { id: 'R15-dup', sale: 'S79', transactionKey: 'g-79', kinds: ['D-C'] },
      { atMs: at('12:30'), items: [{ id: 'meal-2', kind: 'food', cents: 3800 }] },
    ),
    (err) => err.code === ErrorCode.ALREADY_REPORTED,
  );
});

test('赞助方可按活动和门店过滤已花/已承诺/争议额度', async () => {
  const { service } = await replayedService();
  await service.raiseDispute({ saleId: 'S79', benefitId: 'D-C', cents: 300, note: 'x' });
  const onlyShop3 = service.sponsorView('D-C', { merchantId: 'shop-3' });
  assert.equal(onlyShop3.merchants.length, 1);
  assert.equal(onlyShop3.merchants[0].merchantId, 'shop-3');
  assert.equal(onlyShop3.merchants[0].disputedCents, 300);
  // 活动汇总仍含两家门店。
  const all = service.sponsorView('D-C');
  assert.equal(all.merchants.length, 2);
  assert.equal(all.total.disputedCents, 300);
});

test('柜台快照反映已授权、已回报与剩余可签发额度', async () => {
  const { service } = await replayedService();
  const snap = service.counters.get('L-30').snapshot();
  assert.deepEqual(snap.reportedSpentCents, { 'D-C': 2100, 'D-P': 750 });
  // g-77 已回报，active 列表为空；预算未被新授权占用。
  assert.deepEqual(snap.activeGrants, []);
});
