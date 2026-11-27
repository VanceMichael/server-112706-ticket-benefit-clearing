// 赞助方预算台账：按活动×权益×商户记录已花、已承诺（预授权/离线未回报）、争议额度。
// 离线柜台的 budgets 是赞助预算的“专项预留”，在线收银只能动用其余预算，
// 晚回报的合法离线券不能把在线消费挤成超支。

import { DomainError, ErrorCode } from './errors.mjs';
import { sumCents } from './money.mjs';

class BenefitBudget {
  constructor(capCents) {
    this.capCents = capCents;
    this.spentCents = 0;          // 已确证核销的净赞助额（退货后为净额）
    this.committedCents = 0;      // 在线预授权已占未结算
    this.disputedCents = 0;       // 进入争议的金额
    this.earmarkedCents = 0;     // 离线柜台已分配的专项预留
    this.earmarkedSpentCents = 0; // 专项预留中已回报核销的部分
    this.earmarkedCommittedCents = 0; // 专项预留中已授权未回报的部分
  }

  /** 在线可承诺额：总额度扣除已花、已承诺、争议与离线专项预留。 */
  onlineAvailableCents() {
    return this.capCents - this.spentCents - this.committedCents
      - this.disputedCents - this.earmarkedCents;
  }

  reserveOnline(cents) {
    if (cents > this.onlineAvailableCents()) {
      throw new DomainError(ErrorCode.BUDGET_EXCEEDED,
        '赞助活动在线可用预算不足', { available: this.onlineAvailableCents(), asked: cents });
    }
    this.committedCents += cents;
  }

  releaseOnline(cents) {
    this.committedCents -= cents;
  }

  /** 在线预授权转核销：预授权释放，已花增加。实收可能小于预授权。 */
  settleOnline(authorizedCents, actualSponsorCents) {
    this.committedCents -= authorizedCents;
    this.spentCents += actualSponsorCents;
  }

  addEarmark(cents) {
    this.earmarkedCents += cents;
    this.earmarkedCommittedCents += cents;
  }

  /** 离线授权被回报核销：专项内部从“已授权未回报”转为“已花”，总额不变。 */
  markOfflineSpent(cents) {
    this.earmarkedCommittedCents -= cents;
    this.earmarkedSpentCents += cents;
    this.spentCents += cents;
  }

  /** 离线授权作废（凭据显式作废且无消费）：释放专项占用。 */
  releaseOffline(cents) {
    this.earmarkedCommittedCents -= cents;
    this.earmarkedCents -= cents;
  }

  /** 额度收回：未回报部分的专项预留撤销；已回报核销保留。 */
  reclaimEarmark(cents) {
    this.earmarkedCents -= cents;
    this.earmarkedCommittedCents -= cents;
  }

  /** 退货：净已花下降。再用与否只影响票根侧是否回额，活动侧已花都要减。 */
  reduceSpent(cents) {
    this.spentCents -= cents;
    this.earmarkedSpentCents = Math.max(0, this.earmarkedSpentCents - cents);
  }

  /** 再用且仍在窗口：赞助预算可用性同步恢复（已花减少即恢复在线可用）。 */
  markDisputed(cents) {
    this.disputedCents += cents;
  }

  resolveDispute(cents) {
    this.disputedCents -= cents;
  }

  snapshot() {
    return {
      capCents: this.capCents,
      spentCents: this.spentCents,
      committedCents: this.committedCents,
      disputedCents: this.disputedCents,
      earmarkedCents: this.earmarkedCents,
      earmarkedSpentCents: this.earmarkedSpentCents,
      earmarkedCommittedCents: this.earmarkedCommittedCents,
      onlineAvailableCents: this.onlineAvailableCents(),
    };
  }
}

export class SponsorLedger {
  constructor(catalog) {
    /** @type {Map<string, Map<string, BenefitBudget>>} benefitId -> merchantId -> budget */
    this.byBenefit = new Map();
    for (const benefit of catalog.benefits.values()) {
      this.byBenefit.set(benefit.id, new Map());
    }
  }

  budget(benefitId, merchantId, capCents) {
    let perMerchant = this.byBenefit.get(benefitId);
    if (!perMerchant) {
      perMerchant = new Map();
      this.byBenefit.set(benefitId, perMerchant);
    }
    let budget = perMerchant.get(merchantId);
    if (!budget) {
      budget = new BenefitBudget(capCents);
      perMerchant.set(merchantId, budget);
    }
    return budget;
  }

  /** 活动维度（权益下所有门店汇总）。 */
  campaignSummary(benefitId) {
    const perMerchant = this.byBenefit.get(benefitId);
    const rows = [...(perMerchant ?? [])].map(([merchantId, b]) => ({
      merchantId, ...b.snapshot(),
    }));
    const total = rows.reduce((acc, row) => ({
      capCents: acc.capCents + row.capCents,
      spentCents: acc.spentCents + row.spentCents,
      committedCents: acc.committedCents + row.committedCents,
      disputedCents: acc.disputedCents + row.disputedCents,
      earmarkedCents: acc.earmarkedCents + row.earmarkedCents,
      earmarkedSpentCents: acc.earmarkedSpentCents + row.earmarkedSpentCents,
      earmarkedCommittedCents: acc.earmarkedCommittedCents + row.earmarkedCommittedCents,
      onlineAvailableCents: acc.onlineAvailableCents + row.onlineAvailableCents,
    }), {
      capCents: 0, spentCents: 0, committedCents: 0, disputedCents: 0,
      earmarkedCents: 0, earmarkedSpentCents: 0,
      earmarkedCommittedCents: 0, onlineAvailableCents: 0,
    });
    return { benefitId, total, merchants: rows };
  }

  campaignTotals() {
    return [...this.byBenefit.keys()].map((id) => this.campaignSummary(id));
  }
}
