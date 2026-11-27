// 离线柜台额度：赞助方为不能持续联网的柜台分配一段时间内可兑现的分担额度。
// 不变量：
//  1. 柜台每权益的已授权未回报 + 已回报核销不得超过分配 budgets；
//  2. 额度收回后不能新签发；收回前持有效凭据、在有效期内发生的使用仍可回报对账；
//  3. 已显式作废的凭据，设备重连后报回一律拒绝，不能再次占用预算；
//  4. 全额预算在分配时即从在线预算专项预留，晚回报不会把在线消费挤成超支。

import { inHalfOpenWindow } from './time.mjs';
import { DomainError, ErrorCode } from './errors.mjs';

export class OfflineGrant {
  constructor({ key, ticketId, saleId, limits, issuedAt }) {
    this.key = key;
    this.ticketId = ticketId;
    this.saleId = saleId;
    /** 每项权益锁定的最高限额（签发时锁定，事后不随在线变化）。 */
    this.limits = new Map(Object.entries(limits));
    this.issuedAt = issuedAt;
    this.status = 'active'; // active | captured | voided | rejected
    this.reported = null;
  }
}

export class CounterQuota {
  constructor(record, eventDate, { startMs, endMs }) {
    this.id = record.id;
    this.device = record.facts.device;
    this.merchant = record.facts.merchant;
    this.campaign = record.facts.campaign;
    this.startMs = startMs;
    this.endMs = endMs;
    this.budgets = new Map(Object.entries(record.facts.budgets));
    this.grantedCents = new Map([...this.budgets.keys()].map((id) => [id, 0]));
    this.reportedSpentCents = new Map([...this.budgets.keys()].map((id) => [id, 0]));
    this.grants = new Map();
    this.reclaimed = false;
    this.reclaimedAt = null;
  }

  windowOpenAt(atMs) {
    return inHalfOpenWindow(atMs, this.startMs, this.endMs);
  }

  /** 柜台内某权益仍可签发的额度。 */
  issuableCents(benefitId) {
    const budget = this.budgets.get(benefitId) ?? 0;
    return budget - (this.grantedCents.get(benefitId) ?? 0)
      - (this.reportedSpentCents.get(benefitId) ?? 0);
  }

  assertCanIssue(limits, atMs) {
    if (this.reclaimed) {
      throw new DomainError(ErrorCode.QUOTA_RECLAIMED,
        '柜台离线额度已收回，不能新签发', { counter: this.id });
    }
    if (!this.windowOpenAt(atMs)) {
      throw new DomainError(ErrorCode.WINDOW_CLOSED,
        '离线授权不在柜台额度有效期内', { counter: this.id });
    }
    for (const [benefitId, cents] of Object.entries(limits)) {
      if (!this.budgets.has(benefitId)) {
        throw new DomainError(ErrorCode.QUOTA_EXCEEDED,
          '柜台没有该权益的分担额度', { counter: this.id, benefitId });
      }
      if (cents > this.issuableCents(benefitId)) {
        throw new DomainError(ErrorCode.QUOTA_EXCEEDED,
          '柜台剩余离线额度不足',
          { counter: this.id, benefitId, available: this.issuableCents(benefitId), asked: cents });
      }
    }
  }

  issue(grant) {
    this.grants.set(grant.key, grant);
    for (const [benefitId, cents] of grant.limits) {
      this.grantedCents.set(benefitId, (this.grantedCents.get(benefitId) ?? 0) + cents);
    }
  }

  requireGrant(key) {
    const grant = this.grants.get(key);
    if (!grant) {
      throw new DomainError(ErrorCode.CREDENTIAL_UNKNOWN,
        '设备报回的离线凭据无法识别', { key, counter: this.id });
    }
    return grant;
  }

  /** 显式作废：未消费的授权释放，旧设备重连再报回将被拒绝。 */
  voidGrant(key) {
    const grant = this.requireGrant(key);
    if (grant.status !== 'active') {
      throw new DomainError(ErrorCode.ALREADY_REPORTED,
        `凭据当前状态为 ${grant.status}，不能作废`, { key });
    }
    grant.status = 'voided';
    const releases = new Map();
    for (const [benefitId, cents] of grant.limits) {
      this.grantedCents.set(benefitId, this.grantedCents.get(benefitId) - cents);
      releases.set(benefitId, cents);
    }
    return { grant, releases };
  }

  /**
   * 回报核销：校验凭据状态与发生时刻，登记实际赞助额。
   * 未用满的锁定额同步退出柜台授权占用（由调用方处理赞助台账与票根账户）。
   */
  markReported(key, receipt, sponsorByBenefit) {
    const grant = this.requireGrant(key);
    if (grant.status === 'voided') {
      throw new DomainError(ErrorCode.CREDENTIAL_VOID,
        '凭据已确认作废，不能因设备重新连接而再次占用', { key });
    }
    if (grant.status === 'captured') {
      throw new DomainError(ErrorCode.ALREADY_REPORTED, '凭据对应的消费已回报过', { key });
    }
    if (this.reclaimed && receipt.occurredAtMs > this.reclaimedAt) {
      grant.status = 'rejected';
      throw new DomainError(ErrorCode.QUOTA_RECLAIMED,
        '使用发生在额度收回之后，离线券不再可兑现', { key });
    }
    grant.status = 'captured';
    grant.reported = { receiptId: receipt.id, at: receipt.occurredAtMs, sponsorByBenefit };
    const unused = new Map();
    for (const [benefitId, limit] of grant.limits) {
      const spent = sponsorByBenefit.get(benefitId) ?? 0;
      this.grantedCents.set(benefitId, this.grantedCents.get(benefitId) - limit);
      this.reportedSpentCents.set(
        benefitId, (this.reportedSpentCents.get(benefitId) ?? 0) + spent,
      );
      unused.set(benefitId, limit - spent);
    }
    return { grant, unused };
  }

  /** 额度收回：只释放“未授权出去”的剩余预算；已授权未回报部分保留负担直到回报。 */
  reclaim(atMs) {
    if (this.reclaimed) return this.reclaimSnapshot();
    this.reclaimed = true;
    this.reclaimedAt = atMs;
    const releases = new Map();
    for (const benefitId of this.budgets.keys()) {
      releases.set(benefitId, this.issuableCents(benefitId));
    }
    return { counter: this, releases };
  }

  reclaimSnapshot() {
    const releases = new Map();
    for (const benefitId of this.budgets.keys()) releases.set(benefitId, 0);
    return { counter: this, releases };
  }

  /** 窗口结束后仍未回报的授权不再可能产生负担，退出专项预留。 */
  expireUnreported() {
    const releases = new Map();
    for (const grant of this.grants.values()) {
      if (grant.status !== 'active') continue;
      grant.status = 'rejected';
      for (const [benefitId, cents] of grant.limits) {
        this.grantedCents.set(benefitId, this.grantedCents.get(benefitId) - cents);
        releases.set(benefitId, (releases.get(benefitId) ?? 0) + cents);
      }
    }
    return releases;
  }

  snapshot() {
    return {
      id: this.id, device: this.device, merchant: this.merchant,
      window: [this.startMs, this.endMs], reclaimed: this.reclaimed,
      budgets: Object.fromEntries(this.budgets),
      grantedCents: Object.fromEntries(this.grantedCents),
      reportedSpentCents: Object.fromEntries(this.reportedSpentCents),
      activeGrants: [...this.grants.values()].filter((g) => g.status === 'active').map((g) => g.key),
    };
  }
}
