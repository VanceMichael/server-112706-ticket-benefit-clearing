import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshService, at } from './helpers.mjs';
import { ErrorCode } from '../src/errors.mjs';
import { Ticket } from '../src/ticket.mjs';

// 构造一张已检票、无任何预载授权的票根（仅测试用虚构资料）。
function makeTicket(id) {
  return new Ticket(
    { id, facts: { campaign: 'derby-day', alias: `fan:${id}`, enteredAt: '2027-03-18T02:05:00Z', ticketState: 'used' } },
    [],
  );
}

test('叠用必须双向声明：D-C 与 D-Z 不能同单使用', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.authorizeOnline({
      ticketId: 'T2', merchantId: 'shop-9', atMs: at('13:00'),
      expectedVersion: 1, benefitIds: ['D-C', 'D-Z'],
      items: [{ id: 'm1', kind: 'food', cents: 9000 }],
    }),
    (err) => err.code === ErrorCode.NOT_STACKABLE,
  );
});

test('同品类互斥：同单两项 food 权益由球迷二选一，不能并存', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.authorizeOnline({
      ticketId: 'T2', merchantId: 'shop-9', atMs: at('13:00'),
      expectedVersion: 1, benefitIds: ['D-C', 'D-Z'],
      items: [{ id: 'm1', kind: 'food', cents: 9000 }],
    }),
    (err) => err.code === ErrorCode.NOT_STACKABLE,
  );
});

test('D-C 与 D-P 可叠用：同一笔消费分别扣各自限额，逐行可追溯', async () => {
  const { service } = await freshService();
  // 预载授权 g-77 已占满 T1 的 D-C/D-P，先用一张全新虚构票根验证叠用。
  service.tickets.set('T9', makeTicket('T9'));
  const quote = service.quote({
    ticketId: 'T9', merchantId: 'shop-9', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-C', 'D-P'],
    items: [
      { id: 'food-1', kind: 'food', cents: 4200 },
      { id: 'gift-1', kind: 'local-gift', cents: 2200 },
    ],
  });
  assert.equal(quote.selfPayCents, 6400 - 2100 - 750);
  // 报价不占用额度：账户即使已惰性创建，held 仍为 0。
  assert.equal(service.accounts.get('T9', 'D-C').heldCents, 0);

  const { sale } = await service.authorizeOnline({
    ticketId: 'T9', merchantId: 'shop-9', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-C', 'D-P'],
    items: [
      { id: 'food-1', kind: 'food', cents: 4200 },
      { id: 'gift-1', kind: 'local-gift', cents: 2200 },
    ],
  });
  const byId = Object.fromEntries(sale.benefits.map((b) => [b.benefitId, b]));
  assert.equal(byId['D-C'].authorizedCents, 2100);
  assert.equal(byId['D-P'].authorizedCents, 750);
  assert.equal(service.accounts.get('T9', 'D-C').heldCents, 2100);
  assert.equal(service.accounts.get('T9', 'D-P').heldCents, 750);
});

test('权益只能匹配同 kind 商品行：本单无礼品时 D-P 不分摊', async () => {
  const { service } = await freshService();
  service.tickets.set('T9', makeTicket('T9'));
  const quote = service.quote({
    ticketId: 'T9', merchantId: 'shop-9', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-C', 'D-P'],
    items: [{ id: 'food-1', kind: 'food', cents: 4200 }],
  });
  assert.deepEqual(quote.benefits.map((b) => b.benefitId), ['D-C']);
});
