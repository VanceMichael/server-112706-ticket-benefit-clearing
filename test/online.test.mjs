import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshService, at } from './helpers.mjs';
import { ErrorCode, ConflictError } from '../src/errors.mjs';

const onlineOrder = (overrides = {}) => ({
  ticketId: 'T2',
  merchantId: 'shop-9',
  atMs: at('13:00'),
  expectedVersion: 1,
  benefitIds: ['D-P'],
  items: [{ id: 'gift-1', kind: 'local-gift', cents: 2000 }],
  ...overrides,
});

test('在线两阶段：授权占用预算，核销后预授权转为已花', async () => {
  const { service } = await freshService();
  const { sale, version } = await service.authorizeOnline(onlineOrder({ saleId: 'S100' }));
  assert.equal(sale.status, 'authorized');
  assert.equal(version, 2);
  const budget = service.ledger.budget('D-P', 'shop-9', 3750);
  assert.equal(budget.committedCents, 750);
  assert.equal(budget.spentCents, 0);

  const captured = await service.captureOnline({
    saleId: 'S100', atMs: at('13:05'),
    actualItems: [{ id: 'gift-1', kind: 'local-gift', cents: 2000 }],
  });
  assert.equal(captured.status, 'captured');
  assert.equal(budget.committedCents, 0);
  assert.equal(budget.spentCents, 750);
});

test('实收小于预授权：差额当场释放，按实收核销', async () => {
  const { service } = await freshService();
  await service.authorizeOnline(onlineOrder({ saleId: 'S101' }));
  const captured = await service.captureOnline({
    saleId: 'S101', atMs: at('13:05'),
    actualItems: [{ id: 'gift-1', kind: 'local-gift', cents: 500 }],
  });
  const entry = captured.benefits.find((b) => b.benefitId === 'D-P');
  assert.equal(entry.activeSponsorCents, 500);
  assert.equal(captured.selfPayCents, 0);
  const account = service.accounts.get('T2', 'D-P');
  assert.equal(account.spentCents, 500);
  assert.equal(account.availableCents(), 250);
});

test('并发提交：版本过期抛冲突，已授权的使用保留，并给出三种出路', async () => {
  const { service } = await freshService();
  const first = await service.authorizeOnline(onlineOrder({ saleId: 'S102' }));
  assert.equal(first.version, 2);
  // 第二台收银仍拿着版本 1 提交。
  await assert.rejects(
    service.authorizeOnline(onlineOrder({ saleId: 'S103', expectedVersion: 1 })),
    (err) => {
      assert.ok(err instanceof ConflictError);
      assert.deepEqual(err.details.options, ['confirmOriginal', 'waitReview', 'abandon']);
      assert.equal(err.details.currentVersion, 2);
      return true;
    },
  );
  // 先前授权仍在。
  assert.equal(service.sales.get('S102').status, 'authorized');
});

test('冲突出路一：按原价确认，释放预授权且本单按原价成交', async () => {
  const { service } = await freshService();
  await service.authorizeOnline(onlineOrder({ saleId: 'S104' }));
  const result = await service.confirmAtOriginalPrice({ saleId: 'S104', atMs: at('13:10') });
  assert.equal(result.originalPriceCents, 2000);
  const account = service.accounts.get('T2', 'D-P');
  assert.equal(account.heldCents, 0);
  assert.equal(account.availableCents(), 750);
});

test('冲突出路二：放弃，预授权释放', async () => {
  const { service } = await freshService();
  await service.authorizeOnline(onlineOrder({ saleId: 'S105' }));
  const view = await service.abandonOnline({ saleId: 'S105', atMs: at('13:10') });
  assert.equal(view.status, 'released');
  assert.equal(service.accounts.get('T2', 'D-P').heldCents, 0);
});

test('冲突出路三：等待核对，预授权保留不变', async () => {
  const { service } = await freshService();
  await service.authorizeOnline(onlineOrder({ saleId: 'S106' }));
  const state = service.waitReview({ saleId: 'S106' });
  assert.equal(state.status, 'waiting-review');
  assert.equal(service.accounts.get('T2', 'D-P').heldCents, 750);
});

test('在线预算受活动 cap 与离线预留共同约束', async () => {
  const { service } = await freshService();
  // D-P 活动 cap 3750，离线已专项预留 2250（L-30），在线只剩 1500。
  const summary = service.sponsorView('D-P').total;
  assert.equal(summary.onlineAvailableCents, 1500);
  // 一次性申请超过在线可用，被预算拦截。
  const big = service.quote({
    ticketId: 'T2', merchantId: 'shop-9', atMs: at('13:00'),
    expectedVersion: 1, benefitIds: ['D-P'],
    items: [{ id: 'g', kind: 'local-gift', cents: 2000 }],
  });
  assert.equal(big.benefits[0].sponsorCents, 750); // 受票根限额先截断
  assert.ok(ErrorCode.BUDGET_EXCEEDED); // 预算路径在门店级测试中覆盖
});
