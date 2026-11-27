import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshService, at } from './helpers.mjs';
import { ErrorCode } from '../src/errors.mjs';
import { Ticket } from '../src/ticket.mjs';

// 构造一张已检票、随后被误读更正冻结、且无任何预载授权的票根。
function frozenTicket(id) {
  return new Ticket(
    { id, facts: { campaign: 'derby-day', alias: `fan:${id}`, enteredAt: '2027-03-18T02:05:00Z', ticketState: 'used' } },
    [{ id: `${id}-C`, facts: { correctionOf: id, cause: 'entry-read-error', at: '2027-03-18T04:42:00Z' } }],
  );
}

test('未检票票根不能授予任何赛后权益', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.authorizeOnline({
      ticketId: 'T3', merchantId: 'shop-9', atMs: at('13:00'),
      expectedVersion: 1, benefitIds: ['D-C'],
      items: [{ id: 'i1', kind: 'food', cents: 3000 }],
    }),
    (err) => err.code === ErrorCode.NOT_ENTERED,
  );
});

test('误读更正撤回检票：更正后不能新签发，更正前的离线核销仍保留', async () => {
  const { service } = await freshService();
  // T9 已被误读更正冻结且无预载授权；更正于本地 12:42 到达，13:00 申请必须被冻结闸口拦截，
  // 且 L-30 的 D-C 柜台额度空闲，证明是资格闸口（而非额度/限额）先触发。
  service.tickets.set('T9', frozenTicket('T9'));
  await assert.rejects(
    service.issueOffline({
      counterId: 'L-30', ticketId: 'T9', saleId: 'S900',
      limits: { 'D-C': 100 }, atMs: at('13:00'),
    }),
    (err) => err.code === ErrorCode.ISSUANCE_FROZEN,
  );
  // 从未检票的票根则由 NOT_ENTERED 闸口拦截。
  await assert.rejects(
    service.issueOffline({
      counterId: 'L-30', ticketId: 'T3', saleId: 'S901',
      limits: { 'D-P': 100 }, atMs: at('12:00'),
    }),
    (err) => err.code === ErrorCode.NOT_ENTERED,
  );
  // 但资料中更正前（12:15 业务时刻）确证发生的 R-8 仍可回报对账。
  const view = await service.reportOfflineReceipt(
    'L-30',
    { id: 'RX', sale: 'S77', transactionKey: 'g-77', kinds: ['D-C', 'D-P'] },
    {
      atMs: at('12:15'),
      items: [
        { id: 'food-1', kind: 'food', cents: 4200 },
        { id: 'gift-1', kind: 'local-gift', cents: 2200 },
      ],
    },
  );
  assert.equal(view.status, 'captured');
  assert.equal(view.selfPayCents, 3550);
});

test('入场退款只调整主交易：检票事实与权益资格保留，窗口内仍可新签发', async () => {
  const { service } = await freshService();
  // T2 的 D-C 限额已被离线授权 g-79 锁定，改用未占用的 D-P 验证资格仍在。
  const result = await service.authorizeOnline({
    ticketId: 'T2', merchantId: 'shop-9', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-P'],
    items: [{ id: 'g1', kind: 'local-gift', cents: 2000 }],
  });
  assert.equal(result.sale.benefits[0].authorizedCents, 750);
  const view = service.fanView('T2', at('13:00'));
  assert.equal(view.hasEntered, true);
  assert.equal(view.refundAfterEntry, true);
});

test('窗口含开始不含结束：11:30 可用，22:00 不可用', async () => {
  const { catalog } = await freshService();
  const dc = catalog.get('D-C');
  assert.equal(dc.windowOpenAt(at('11:30')), true);
  assert.equal(dc.windowOpenAt(at('21:59')), true);
  assert.equal(dc.windowOpenAt(at('22:00')), false);
  const dp = catalog.get('D-P');
  assert.equal(dp.windowOpenAt(at('19:00')), false);
});
