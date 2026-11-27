import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshService, at } from './helpers.mjs';
import { ErrorCode } from '../src/errors.mjs';
import { Ticket } from '../src/ticket.mjs';

function enteredTicket(id) {
  return new Ticket(
    { id, facts: { campaign: 'derby-day', alias: `fan:${id}`, enteredAt: '2027-03-18T02:05:00Z', ticketState: 'used' } },
    [],
  );
}

test('收银员视图只含本单：无票根别名、票面价格或其他消费', async () => {
  const { service } = await freshService();
  service.tickets.set('T9', enteredTicket('T9'));
  const { sale } = await service.authorizeOnline({
    ticketId: 'T9', merchantId: 'shop-9', atMs: at('13:00'), expectedVersion: 1,
    benefitIds: ['D-C'], items: [{ id: 'm', kind: 'food', cents: 3000 }],
  });
  const view = sale;
  assert.equal(view.alias, undefined);
  assert.equal(view.ticketId, undefined);
  assert.equal(view.ticketState, undefined);
  assert.ok(!JSON.stringify(view).includes('fan:T9'));
  // 商家应收视图同样不含球迷身份。
  const receivables = service.merchantReceivables('shop-9');
  assert.ok(receivables.every((r) => r.alias === undefined));
});

test('球迷视图可分辨可用权益与暂由设备保留的权益', async () => {
  const { service } = await freshService();
  const view = service.fanView('T1', at('13:00'));
  const dc = view.benefits.find((b) => b.benefitId === 'D-C');
  assert.equal(dc.heldByDeviceCents, 2100); // g-77 离线授权占用
  assert.equal(dc.availableCents, 0);
  assert.equal(dc.kind, 'food');
});

test('同行授权：发放匿名凭据，代用时不暴露票根身份且次数受限', async () => {
  const { service } = await freshService();
  service.tickets.set('T9', enteredTicket('T9'));
  const delegation = await service.createDelegation({
    ticketId: 'T9', benefitIds: ['D-C'], expireAt: at('18:00'), maxUses: 1,
  });
  assert.ok(delegation.code.startsWith('del-'));
  const result = await service.redeemDelegation({
    code: delegation.code, merchantId: 'shop-9', atMs: at('13:00'), expectedVersion: 2,
    items: [{ id: 'm', kind: 'food', cents: 3000 }],
  });
  assert.equal(result.delegated, true);
  assert.ok(!JSON.stringify(result.sale).includes('fan:T9'));
  // 一次性凭据再次使用被拒（授权已使版本递增，且凭据本身已 consumed）。
  await assert.rejects(
    service.redeemDelegation({
      code: delegation.code, merchantId: 'shop-9', atMs: at('13:30'), expectedVersion: 2,
      items: [{ id: 'm2', kind: 'food', cents: 1000 }],
    }),
    (err) => err.code === ErrorCode.CREDENTIAL_VOID,
  );
});

test('同行授权过期后不能代用', async () => {
  const { service } = await freshService();
  service.tickets.set('T9', enteredTicket('T9'));
  const delegation = await service.createDelegation({
    ticketId: 'T9', benefitIds: ['D-C'], expireAt: at('14:00'), maxUses: 1,
  });
  await assert.rejects(
    service.redeemDelegation({
      code: delegation.code, merchantId: 'shop-9', atMs: at('14:30'), expectedVersion: 1,
      items: [{ id: 'm', kind: 'food', cents: 1000 }],
    }),
    (err) => err.code === ErrorCode.WINDOW_CLOSED,
  );
});

test('未知匿名凭据被拒绝而非降级为他人权益', async () => {
  const { service } = await freshService();
  await assert.rejects(
    service.redeemDelegation({
      code: 'del-unknown', merchantId: 'shop-9', atMs: at('13:00'), expectedVersion: 1,
      items: [{ id: 'm', kind: 'food', cents: 1000 }],
    }),
    (err) => err.code === ErrorCode.CREDENTIAL_UNKNOWN,
  );
});
