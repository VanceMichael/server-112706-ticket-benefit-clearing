// 票根权益服务：统一编排票务资格、权益目录、赞助预算、在线两阶段核销与离线柜台。
// 所有写操作在进程内串行化；票根版本号用于检测并发提交，冲突时给出
// “按原价确认 / 等待核对 / 放弃”三种出路，先前已获授权的使用始终保留。

import { randomUUID } from 'node:crypto';
import { BenefitAccounts } from './benefit-account.mjs';
import { CounterQuota, OfflineGrant } from './offline.mjs';
import { DelegationRegistry } from './delegation.mjs';
import { Sale, allocateBenefits } from './sales.mjs';
import { SponsorLedger } from './sponsor-ledger.mjs';
import { DomainError, ErrorCode, ConflictError } from './errors.mjs';
import { sumCents } from './money.mjs';
import { localAt } from './time.mjs';

export class BenefitService {
  constructor({ catalog, tickets, eventDate }) {
    this.catalog = catalog;
    this.tickets = tickets;
    this.eventDate = eventDate;
    this.accounts = new BenefitAccounts();
    this.ledger = new SponsorLedger(catalog);
    this.counters = new Map();
    this.sales = new Map();
    this.delegations = new DelegationRegistry();
    this.queue = Promise.resolve();
  }

  /** 串行化写操作，保证同进程内不会交叉记账。 */
  #transact(job) {
    const run = this.queue.then(() => job());
    // 队列不因单个失败而中断。
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  // ---------- 离线柜台注册（含资料中预先签发的锁定授权） ----------

  registerCounter(record, preloadedGrants = []) {
    const startMs = localAt(this.eventDate, record.facts.from);
    const endMs = localAt(this.eventDate, record.facts.until);
    const counter = new CounterQuota(record, this.eventDate, { startMs, endMs });
    this.counters.set(counter.id, counter);
    for (const [benefitId, cents] of counter.budgets) {
      const budget = this.ledger.budget(benefitId, counter.merchant, this.catalog.require(benefitId).capCents);
      budget.addEarmark(cents);
    }
    for (const preloaded of preloadedGrants) {
      this.#registerPreloadedGrant(counter, preloaded);
    }
    return counter;
  }

  #registerPreloadedGrant(counter, facts) {
    const grant = new OfflineGrant({
      key: facts.key,
      ticketId: facts.ticket,
      saleId: facts.sale,
      limits: facts.limits,
      issuedAt: counter.startMs,
    });
    counter.issue(grant);
    const ticket = this.tickets.get(grant.ticketId);
    for (const [benefitId, cents] of grant.limits) {
      const benefit = this.catalog.require(benefitId);
      const account = this.accounts.ensure(ticket, benefit);
      account.reserve(cents);
    }
    // 资料装载是初始状态，不产生版本事件；运行时新签发才递增版本。
    return grant;
  }

  // ---------- 在线收银：报价、授权、核销 ----------

  /**
   * 报价：返回本单每份权益的可享额与自付，不占用任何额度。
   * 收银员只能拿到本单数据，看不到该票根其他消费与票面价格。
   */
  quote({ ticketId, merchantId, items, benefitIds, atMs, expectedVersion }) {
    const ticket = this.#requireTicket(ticketId);
    this.#checkVersion(ticket, expectedVersion);
    this.#assertIssuable(ticket, benefitIds, atMs);
    const caps = this.#onlineCaps(ticket, merchantId, benefitIds);
    const grossCents = sumCents(items.map((line) => line.cents));
    const { shares, lineSponsor } = allocateBenefits(this.catalog, items, benefitIds, caps);
    const selfPay = grossCents - sumCents([...shares.values()]);
    return {
      ticketVersion: ticket.version,
      grossCents,
      lines: items.map((line) => ({
        ...line,
        sponsor: lineSponsor.get(line.id) ?? null,
      })),
      benefits: [...shares.entries()].map(([benefitId, sponsorCents]) => ({
        benefitId, sponsorCents, selfPayOnMatching: 0,
      })),
      selfPayCents: selfPay,
    };
  }

  authorizeOnline(input) {
    return this.#transact(() => this.#authorizeOnline(input));
  }

  #authorizeOnline({
    ticketId, merchantId, items, benefitIds, atMs, expectedVersion,
    saleId = `sale-${randomUUID()}`,
  }) {
    const ticket = this.#requireTicket(ticketId);
    this.#checkVersion(ticket, expectedVersion);
    this.#assertIssuable(ticket, benefitIds, atMs);
    this.#assertSaleIdFree(saleId);
    const caps = this.#onlineCaps(ticket, merchantId, benefitIds);
    const grossCents = sumCents(items.map((line) => line.cents));
    const { shares, lineSponsor } = allocateBenefits(this.catalog, items, benefitIds, caps);
    if (shares.size === 0) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, '所选权益在本单没有可兑现金额');
    }
    const sale = new Sale({
      saleId, ticketId, merchantId, channel: 'online', atMs, grossCents, items,
      shares, lineSponsor, ticketVersion: ticket.version,
    });
    this.#holdAuthorized(sale, { offline: false });
    this.sales.set(saleId, sale);
    ticket.bumpVersion();
    sale.record({ type: 'authorized', atMs, shares: [...shares] });
    return { sale: sale.cashierView(), version: ticket.version };
  }

  /** 实际消费小于预授权时按实收核销，差额当场释放。 */
  captureOnline({ saleId, atMs, actualItems }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      if (sale.channel !== 'online') throw new DomainError(ErrorCode.NOT_FOUND, '在线接口不能处理离线单');
      const ticket = this.#requireTicket(sale.ticketId);
      const caps = new Map([...sale.benefits].map(([id, b]) => [id, b.authorizedCents]));
      const { shares: actual } = allocateBenefits(this.catalog, actualItems, [...sale.benefits.keys()], caps);
      this.#captureWithActual(sale, actual, atMs, { offline: false });
      sale.grossCents = sumCents(actualItems.map((line) => line.cents));
      sale.items = actualItems.map((line) => ({ ...line }));
      ticket.bumpVersion();
      return sale.cashierView();
    });
  }

  /** 冲突出路：放弃并释放预授权。 */
  abandonOnline({ saleId, atMs }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      if (sale.status !== 'authorized') {
        throw new DomainError(ErrorCode.ALREADY_REPORTED, '只有预授权中的消费可以放弃');
      }
      this.#releaseAuthorization(sale, { offline: false });
      sale.markReleased();
      sale.record({ type: 'abandoned', atMs });
      this.#requireTicket(sale.ticketId).bumpVersion();
      return sale.cashierView();
    });
  }

  /** 冲突出路：等待核对——预授权保留，状态不变，供后台核对后再决定。 */
  waitReview({ saleId }) {
    const sale = this.#requireSale(saleId);
    return { status: 'waiting-review', sale: sale.cashierView() };
  }

  /** 冲突出路：按原价确认，即不使用优惠、释放预授权后按原价成交。 */
  confirmAtOriginalPrice({ saleId, atMs }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      if (sale.status !== 'authorized') {
        throw new DomainError(ErrorCode.ALREADY_REPORTED, '只有预授权中的消费可以改按原价');
      }
      this.#releaseAuthorization(sale, { offline: false });
      sale.markReleased();
      sale.record({ type: 'confirmed-original-price', atMs });
      this.#requireTicket(sale.ticketId).bumpVersion();
      return {
        saleId, originalPriceCents: sale.grossCents,
        message: '优惠已释放，本单按原价确认',
      };
    });
  }

  // ---------- 离线柜台：签发与晚回报 ----------

  issueOffline({
    counterId, ticketId, saleId, limits, atMs, key = `g-${randomUUID()}`,
  }) {
    return this.#transact(() => {
      const counter = this.#requireCounter(counterId);
      const ticket = this.#requireTicket(ticketId);
      const benefitIds = Object.keys(limits);
      // 资格闸口必须先于柜台额度与票根限额：冻结/未检票一律不新签发。
      this.#assertIssuable(ticket, benefitIds, atMs);
      counter.assertCanIssue(limits, atMs);
      this.#assertSaleIdFree(saleId);
      if (counter.grants.has(key)) {
        throw new DomainError(ErrorCode.ALREADY_REPORTED, '离线凭据编号冲突', { key });
      }
      // 票根限额仍要在签发时校验：离线授权不能突破本人权益上限。
      for (const [benefitId, cents] of Object.entries(limits)) {
        const account = this.accounts.ensure(ticket, this.catalog.require(benefitId));
        account.reserve(cents);
      }
      const grant = new OfflineGrant({ key, ticketId, saleId, limits, issuedAt: atMs });
      counter.issue(grant);
      ticket.bumpVersion();
      return {
        key, counterId: counter.id, merchant: counter.merchant,
        limits: { ...limits }, ticketVersion: ticket.version,
      };
    });
  }

  /** 已确认作废的凭据不能因旧设备重连再次占用；作废时若无消费则释放占用。 */
  voidOfflineCredential({ counterId, key, atMs }) {
    return this.#transact(() => {
      const counter = this.#requireCounter(counterId);
      const { grant, releases } = counter.voidGrant(key);
      const ticket = this.#requireTicket(grant.ticketId);
      for (const [benefitId, cents] of releases) {
        this.accounts.get(ticket.ticketId, benefitId).voidHold(cents);
        this.ledger.budget(benefitId, counter.merchant, this.catalog.require(benefitId).capCents)
          .releaseOffline(cents);
      }
      ticket.bumpVersion();
      grant.voidedAt = atMs;
      return { key, status: 'voided', releases: Object.fromEntries(releases) };
    });
  }

  /**
   * 柜台设备重连后回报一条回执。
   * 合法性规则：凭据存在且未作废、消费在收回之前、回报按 occurredAt 重放业务时刻。
   */
  reportOfflineReceipt(counterId, receipt, { items, atMs }) {
    return this.#transact(() => {
      const counter = this.#requireCounter(counterId);
      const key = receipt.transactionKey;
      const grant = counter.requireGrant(key);
      // 先做状态与时刻校验，作废/收回后的回报直接拒绝且不留核销。
      if (grant.status === 'voided') {
        throw new DomainError(ErrorCode.CREDENTIAL_VOID,
          '凭据已确认作废，设备重新连接也不能再次占用', { key });
      }
      if (counter.reclaimed && atMs > counter.reclaimedAt) {
        grant.status = 'rejected';
        throw new DomainError(ErrorCode.QUOTA_RECLAIMED,
          '使用发生在额度收回之后', { key });
      }
      const ticket = this.#requireTicket(grant.ticketId);
      const benefitIds = receipt.kinds;
      const caps = new Map(benefitIds.map((id) => [id, grant.limits.get(id) ?? 0]));
      const grossCents = sumCents(items.map((line) => line.cents));
      const { shares, lineSponsor } = allocateBenefits(this.catalog, items, benefitIds, caps);
      const sale = new Sale({
        saleId: receipt.sale, ticketId: ticket.ticketId, merchantId: counter.merchant,
        channel: 'offline', atMs, grossCents, items, shares, lineSponsor,
        credentialKey: key, counterId: counter.id, device: counter.device,
        ticketVersion: ticket.version,
      });
      this.sales.set(receipt.sale, sale);
      const sponsorByBenefit = new Map(shares);
      const { unused } = counter.markReported(key, { id: receipt.id, occurredAtMs: atMs }, sponsorByBenefit);
      this.#settleOfflineCapture(counter, sale, grant, unused, atMs);
      ticket.bumpVersion();
      return sale.cashierView();
    });
  }

  /** 额度收回：未授权出去的剩余预算立刻回到在线池；已授权未回报部分保留负担。 */
  reclaimCounter(counterId, atMs) {
    return this.#transact(() => {
      const counter = this.#requireCounter(counterId);
      const { releases } = counter.reclaim(atMs);
      for (const [benefitId, cents] of releases) {
        if (cents > 0) {
          this.ledger.budget(benefitId, counter.merchant, this.catalog.require(benefitId).capCents)
            .reclaimEarmark(cents);
        }
      }
      return counter.snapshot();
    });
  }

  /** 窗口结束清理：仍未回报的授权不再可能产生负担。 */
  expireCounter(counterId) {
    return this.#transact(() => {
      const counter = this.#requireCounter(counterId);
      const rejectedGrants = [...counter.grants.values()].filter((g) => g.status === 'active');
      const releases = counter.expireUnreported();
      for (const [benefitId, cents] of releases) {
        this.ledger.budget(benefitId, counter.merchant, this.catalog.require(benefitId).capCents)
          .releaseOffline(cents);
      }
      for (const grant of rejectedGrants) {
        const ticket = this.#requireTicket(grant.ticketId);
        for (const [benefitId, cents] of grant.limits) {
          this.accounts.get(ticket.ticketId, benefitId)?.voidHold(cents);
        }
      }
      return counter.snapshot();
    });
  }

  // ---------- 退货与再用 ----------

  /**
   * 已核销消费的部分/整行退货。
   * 被退掉的赞助份额减少可清分金额；是否回到账户取决于再用约定且仍在使用窗口。
   */
  returnItems({ saleId, returns, atMs, receiptId }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      if (sale.status !== 'captured') {
        throw new DomainError(ErrorCode.ALREADY_REPORTED, '只有已核销消费可以退货');
      }
      const reduction = sale.computeReturnReduction(returns);
      const outcome = [];
      for (const [benefitId, cents] of reduction) {
        const benefit = this.catalog.require(benefitId);
        const account = this.accounts.get(sale.ticketId, benefitId);
        const withinWindow = benefit.windowOpenAt(atMs);
        const { reused } = account.applyReturn(cents, { withinWindow });
        // reduceSpent 同时调整已花与离线专项已花，避免重复扣减。
        const budget = this.ledger.budget(benefitId, sale.merchantId, benefit.capCents);
        budget.reduceSpent(cents);
        outcome.push({ benefitId, reducedSponsorCents: cents, reused, withinWindow });
      }
      sale.noteReturn(reduction);
      sale.record({ type: 'return', atMs, receiptId, reduction: [...reduction] });
      this.#requireTicket(sale.ticketId).bumpVersion();
      return { sale: sale.cashierView(), outcome };
    });
  }

  // ---------- 同行者匿名代用 ----------

  createDelegation({ ticketId, benefitIds, expireAt, maxUses = 1 }) {
    return this.#transact(() => {
      const ticket = this.#requireTicket(ticketId);
      const delegation = this.delegations.issue(ticketId, benefitIds, { expireAt, maxUses });
      ticket.bumpVersion();
      return { code: delegation.code, benefitIds, expireAt, maxUses };
    });
  }

  redeemDelegation({ code, merchantId, items, atMs, expectedVersion }) {
    return this.#transact(() => {
      const delegation = this.delegations.require(code);
      delegation.assertUsable(atMs);
      const sale = this.#authorizeOnline({
        ticketId: delegation.ticketId,
        merchantId,
        items,
        benefitIds: delegation.benefitIds,
        atMs,
        expectedVersion,
      });
      delegation.markUsed(sale.sale.saleId);
      return { ...sale, delegated: true };
    });
  }

  // ---------- 争议：隔离争议额度，核对后再归责 ----------

  /**
   * 对已核销单的部分/全部净赞助额提出争议。
   * 争议金额从可用预算隔离（不能再被新消费占用），核销记录本身保留。
   */
  raiseDispute({ saleId, benefitId, cents, note }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      const entry = sale.benefits.get(benefitId);
      if (!entry) throw new DomainError(ErrorCode.NOT_FOUND, '争议权益不属于该消费');
      const net = entry.capturedSponsorCents - entry.returnedSponsorCents;
      if (cents > net) {
        throw new DomainError(ErrorCode.LIMIT_EXCEEDED, '争议金额不能超过净赞助额', { net, asked: cents });
      }
      sale.disputedCents = (sale.disputedCents ?? 0) + cents;
      const budget = this.ledger.budget(benefitId, sale.merchantId, this.catalog.require(benefitId).capCents);
      budget.markDisputed(cents);
      sale.record({ type: 'dispute-raised', cents, note });
      return { saleId, benefitId, disputedCents: sale.disputedCents };
    });
  }

  /** 争议核对完成：归责给活动（争议解除，额度继续占用）或商家（冲减可清分额）。 */
  resolveDispute({ saleId, benefitId, cents, outcome }) {
    return this.#transact(() => {
      const sale = this.#requireSale(saleId);
      const budget = this.ledger.budget(benefitId, sale.merchantId, this.catalog.require(benefitId).capCents);
      budget.resolveDispute(cents);
      if (outcome === 'merchant-liable') {
        budget.reduceSpent(cents);
        const entry = sale.benefits.get(benefitId);
        entry.returnedSponsorCents += cents; // 商家承担，等同可清分额下降
      }
      sale.record({ type: 'dispute-resolved', cents, outcome });
      return { saleId, benefitId, outcome };
    });
  }

  // ---------- 查询视图（按角色裁剪，防止越权看到其他消费/票面价格） ----------

  fanView(ticketId, atMs = Date.now()) {
    const ticket = this.#requireTicket(ticketId);
    return {
      alias: ticket.alias,
      hasEntered: ticket.hasEntered,
      refundAfterEntry: ticket.refundedAt != null,
      issuanceFrozenAt: ticket.entryWithdrawnAt,
      version: ticket.version,
      benefits: this.accounts.forTicket(ticketId).map((account) => {
        const benefit = this.catalog.require(account.benefitId);
        return {
          ...account.fanView(),
          kind: benefit.kind,
          windowOpen: benefit.windowOpenAt(atMs),
          reusableAfterReturn: benefit.reusableAfterReturn,
        };
      }),
    };
  }

  sponsorView(benefitId, { merchantId } = {}) {
    const summary = this.ledger.campaignSummary(benefitId);
    const merchants = merchantId
      ? summary.merchants.filter((row) => row.merchantId === merchantId)
      : summary.merchants;
    return { benefitId, total: summary.total, merchants };
  }

  /** 商家核对每次消费的应收：应收 = 自付 + 净赞助。 */
  merchantReceivables(merchantId) {
    return [...this.sales.values()]
      .filter((sale) => sale.merchantId === merchantId && sale.status === 'captured')
      .map((sale) => ({
        saleId: sale.saleId,
        channel: sale.channel,
        grossCents: sale.grossCents,
        netSponsorCents: sale.capturedSponsorCents - sale.returnedSponsorCents,
        receivableCents: sale.selfPayCents(),
        disputedCents: sale.disputedCents ?? 0,
      }));
  }

  // ---------- 内部工具 ----------

  #requireTicket(ticketId) {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) throw new DomainError(ErrorCode.NOT_FOUND, `找不到票根 ${ticketId}`, { ticketId });
    return ticket;
  }

  #requireCounter(counterId) {
    const counter = this.counters.get(counterId);
    if (!counter) throw new DomainError(ErrorCode.NOT_FOUND, `找不到离线柜台 ${counterId}`, { counterId });
    return counter;
  }

  #requireSale(saleId) {
    const sale = this.sales.get(saleId);
    if (!sale) throw new DomainError(ErrorCode.NOT_FOUND, `找不到消费 ${saleId}`, { saleId });
    return sale;
  }

  #assertSaleIdFree(saleId) {
    if (this.sales.has(saleId)) {
      throw new DomainError(ErrorCode.ALREADY_REPORTED, `消费编号已存在 ${saleId}`, { saleId });
    }
  }

  #checkVersion(ticket, expectedVersion) {
    if (expectedVersion != null && expectedVersion !== ticket.version) {
      // 带上当前仍有效的授权与可重新报价结果，方便收银员选择出路。
      throw new ConflictError(this.fanView(ticket.ticketId), {
        expectedVersion, currentVersion: ticket.version,
      });
    }
  }

  #assertIssuable(ticket, benefitIds, atMs) {
    const gate = ticket.canIssueAt(atMs);
    if (!gate.ok) throw new DomainError(gate.code, gate.reason, { ticketId: ticket.ticketId });
    for (const benefitId of benefitIds) {
      const benefit = this.catalog.require(benefitId);
      if (!benefit.windowOpenAt(atMs)) {
        throw new DomainError(ErrorCode.WINDOW_CLOSED,
          `权益 ${benefitId} 不在使用窗口内`, { benefitId });
      }
    }
  }

  /** 在线可用上限：票根本人剩余限额与赞助在线可用预算取小。 */
  #onlineCaps(ticket, merchantId, benefitIds) {
    return new Map(benefitIds.map((benefitId) => {
      const benefit = this.catalog.require(benefitId);
      const account = this.accounts.ensure(ticket, benefit);
      const budget = this.ledger.budget(benefitId, merchantId, benefit.capCents);
      return [benefitId, Math.min(account.availableCents(), budget.onlineAvailableCents())];
    }));
  }

  #holdAuthorized(sale, { offline }) {
    for (const [benefitId, entry] of sale.benefits) {
      const benefit = this.catalog.require(benefitId);
      const account = this.accounts.ensure(this.#requireTicket(sale.ticketId), benefit);
      account.reserve(entry.authorizedCents);
      const budget = this.ledger.budget(benefitId, sale.merchantId, benefit.capCents);
      if (offline) budget.markOfflineSpent(entry.authorizedCents);
      else budget.reserveOnline(entry.authorizedCents);
    }
  }

  #releaseAuthorization(sale, { offline }) {
    for (const [benefitId, entry] of sale.benefits) {
      const account = this.accounts.get(sale.ticketId, benefitId);
      account.release(entry.authorizedCents);
      const budget = this.ledger.budget(benefitId, sale.merchantId, this.catalog.require(benefitId).capCents);
      if (offline) budget.releaseOffline(entry.authorizedCents);
      else budget.releaseOnline(entry.authorizedCents);
    }
  }

  #captureWithActual(sale, actualShares, atMs, { offline }) {
    for (const [benefitId, entry] of sale.benefits) {
      const actualCents = actualShares.get(benefitId) ?? 0;
      const account = this.accounts.get(sale.ticketId, benefitId);
      const budget = this.ledger.budget(benefitId, sale.merchantId, this.catalog.require(benefitId).capCents);
      if (actualCents < entry.authorizedCents) {
        // 仅预算台账需要先释放预授权差额；账户侧由 capture 一次性结转。
        const diff = entry.authorizedCents - actualCents;
        if (offline) budget.releaseOffline(diff);
        else budget.releaseOnline(diff);
      }
      account.capture(entry.authorizedCents, actualCents);
      if (offline) budget.markOfflineSpent(actualCents);
      else budget.settleOnline(entry.authorizedCents, actualCents);
    }
    sale.markCaptured(actualShares);
    sale.record({ type: 'captured', atMs, shares: [...actualShares] });
  }

  #settleOfflineCapture(counter, sale, grant, unusedByBenefit, atMs) {
    const actualShares = new Map();
    for (const [benefitId, entry] of sale.benefits) {
      actualShares.set(benefitId, entry.authorizedCents);
      const account = this.accounts.get(sale.ticketId, benefitId);
      // capture 会把整笔锁定从 held 转 spent，未用满部分自然回到可用，不再单独 release。
      account.capture(grant.limits.get(benefitId), entry.authorizedCents);
      const budget = this.ledger.budget(benefitId, counter.merchant, this.catalog.require(benefitId).capCents);
      budget.markOfflineSpent(entry.authorizedCents);
    }
    sale.markCaptured(actualShares);
    sale.record({ type: 'captured', atMs, via: 'offline-report', key: grant.key });
  }
}
