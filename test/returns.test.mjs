import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replayedService, freshService, at } from './helpers.mjs';
import { Ticket } from '../src/ticket.mjs';

test('部分退货按行比例向下取整减少赞助；可再用且在窗口内则回额', async () => {
  const { service } = await replayedService();
  const account = service.accounts.get('T1', 'D-C');
  // R-31 已退 food-1 一半（2100/4200），赞助 2100 按比例减 1050，D-C 可再用故回额。
  assert.equal(account.spentCents, 1050);
  assert.equal(account.returnedCents, 1050);
  assert.equal(account.recreditedCents, 1050);
  assert.equal(account.availableCents(), 1050); // 2100 限额 - 净已花 1050
});

test('整行退货退回原赞助额，不做比例取整', async () => {
  const { service } = await replayedService();
  const { sale } = await service.returnItems({
    saleId: 'S79', returns: [{ id: 'meal-2', cents: 3800 }], atMs: at('14:00'), receiptId: 'R-full',
  });
  const dc = sale.benefits.find((b) => b.benefitId === 'D-C');
  assert.equal(dc.returnedSponsorCents, 2100);
  assert.equal(dc.activeSponsorCents, 0);
});

test('不可再用权益退货：可清分额下降但票根限额不恢复', async () => {
  const { service } = await replayedService();
  // D-P reusableAfterReturn=false；构造一次 D-P 退货（S77 的礼品整行退）。
  const account = service.accounts.get('T1', 'D-P');
  const limitBefore = account.limitCents;
  const { outcome } = await service.returnItems({
    saleId: 'S77',
    returns: [{ id: 'gift-1', cents: 2200 }],
    atMs: at('14:00'),
    receiptId: 'R-gift',
  });
  const dp = outcome.find((o) => o.benefitId === 'D-P');
  assert.equal(dp.reused, false);
  // 净已花降为 0（可清分额减少），但额度进 forfeited，可用不恢复。
  assert.equal(account.spentCents, 0);
  assert.equal(account.availableCents(), 0);
  assert.equal(account.forfeitedCents, 750);
  assert.equal(account.limitCents, limitBefore);
  assert.equal(account.returnedCents, 750);
});

test('窗口外退货：即使约定可再用也不回额，只减少可清分金额', async () => {
  const { service } = await replayedService();
  // D-C 窗口到 22:00；22:30 退货，reusableAfterReturn=true 但窗口已过。
  const { outcome } = await service.returnItems({
    saleId: 'S77',
    returns: [{ id: 'food-1', cents: 1000 }],
    atMs: at('22:30'),
    receiptId: 'R-late',
  });
  const dc = outcome.find((o) => o.benefitId === 'D-C');
  assert.equal(dc.withinWindow, false);
  assert.equal(dc.reused, false);
});

test('退货后赞助活动已花同步下降，商家应收按净额重算', async () => {
  const { service } = await replayedService();
  const spentBefore = service.sponsorView('D-C').total.spentCents;
  await service.returnItems({
    saleId: 'S79', returns: [{ id: 'meal-2', cents: 1900 }], atMs: at('14:00'), receiptId: 'R-half',
  });
  // 退一半：2100 赞助按比例 floor(2100*1900/3800)=1050
  const spentAfter = service.sponsorView('D-C').total.spentCents;
  assert.equal(spentBefore - spentAfter, 1050);
  const receivable = service.merchantReceivables('shop-3').find((r) => r.saleId === 'S79');
  assert.equal(receivable.netSponsorCents, 1050);
});
