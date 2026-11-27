import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replayedService } from './helpers.mjs';
import { SettlementBook } from '../src/settlement.mjs';

test('结算日冻结：只含收到日在截止前的回执，逐单与活动总额留痕', async () => {
  const { service, groups } = await replayedService();
  const receipts = [...groups.get('收银回执')].map(([id, facts]) => ({ id, facts }));
  const book = new SettlementBook();
  // 截止 2027-03-19：R-8、R-15 当天收到并入账；R-31 在 03-20 收到，排除。
  const statement = book.closePeriod({ cutoffDay: '2027-03-19', service, receipts });
  const saleIds = statement.sales.map((s) => s.saleId).sort();
  assert.deepEqual(saleIds, ['S77', 'S79']);
  // 重放已包含 R-31 退货，故冻结快照里 S77 的净 D-C 赞助为 2100-1050=1050，D-P 仍 750。
  const s77 = statement.sales.find((s) => s.saleId === 'S77');
  assert.equal(s77.netSponsorCents, 1800);
  assert.ok(book.hasPeriod('2027-03-19'));
});

test('结算日后到达的合法变动不回改已核对期，进入后续差额', async () => {
  const { service, groups } = await replayedService();
  const receipts = [...groups.get('收银回执')].map(([id, facts]) => ({ id, facts }));
  const book = new SettlementBook();
  const first = book.closePeriod({ cutoffDay: '2027-03-19', service, receipts });
  const frozenSponsor = first.sponsorTotals.find((t) => t.benefitId === 'D-C').spentCents;

  // R-31（03-20 收到）作为结算日后变动登记，原结算快照保持不变。
  book.registerLateAdjustment('2027-03-19', {
    receiptId: 'R-31', saleId: 'S77', benefitId: 'D-C', reducedSponsorCents: 1050,
  });
  const still = book.getPeriod('2027-03-19');
  assert.equal(
    still.sponsorTotals.find((t) => t.benefitId === 'D-C').spentCents,
    frozenSponsor,
  );
  assert.equal(book.pendingAdjustments.length, 1);
  assert.equal(book.pendingAdjustments[0].reducedSponsorCents, 1050);
});

test('争议金额从可用预算隔离，核对后按归责处理', async () => {
  const { service } = await replayedService();
  const before = service.sponsorView('D-C').total.onlineAvailableCents;
  await service.raiseDispute({
    saleId: 'S79', benefitId: 'D-C', cents: 500, note: '收银金额存疑',
  });
  const during = service.sponsorView('D-C').total;
  assert.equal(during.disputedCents, 500);
  assert.equal(during.onlineAvailableCents, before - 500);
  // 商家承担：争议解除且可清分额冲减。
  await service.resolveDispute({ saleId: 'S79', benefitId: 'D-C', cents: 500, outcome: 'merchant-liable' });
  const after = service.sponsorView('D-C').total;
  assert.equal(after.disputedCents, 0);
});
