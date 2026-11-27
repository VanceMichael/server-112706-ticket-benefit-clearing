// 销售聚合：一笔消费可由多项可叠用权益共享，每项权益只匹配同 kind 的商品行。
// 同品类互斥优惠由球迷选择——同一笔单里不允许两项同 kind 权益并存。
// 逐行记录赞助额，部分退货才能按行退还比例精确减少可清分金额。

import { sumCents, proportionalFloor } from './money.mjs';
import { DomainError, ErrorCode } from './errors.mjs';

/**
 * 计算权益分摊。
 * @param {import('./catalog.mjs').Catalog} catalog
 * @param {Array<{id:string, kind:string, cents:number}>} items
 * @param {string[]} selectedBenefitIds 球迷选择的权益（顺序即球迷选择顺序）
 * @param {Map<string, number>} capsByBenefit 本次每项权益可动用的最高赞助额
 * @returns {{shares:Map<string, number>, lineSponsor:Map<string, {benefitId:string, sponsorCents:number}>}}
 */
export function allocateBenefits(catalog, items, selectedBenefitIds, capsByBenefit) {
  const stackCheck = catalog.assertStackable(selectedBenefitIds);
  if (!stackCheck.ok) {
    throw new DomainError(ErrorCode.NOT_STACKABLE,
      '两项权益未互相声明可叠用', { pair: stackCheck.pair });
  }
  const chosenKinds = new Map();
  for (const id of selectedBenefitIds) {
    const kind = catalog.require(id).kind;
    if (chosenKinds.has(kind)) {
      throw new DomainError(ErrorCode.NOT_STACKABLE,
        '同一品类的互斥优惠只能选择一项', { kind, benefits: [chosenKinds.get(kind), id] });
    }
    chosenKinds.set(kind, id);
  }

  const shares = new Map();
  const lineSponsor = new Map();
  for (const benefitId of selectedBenefitIds) {
    const benefit = catalog.require(benefitId);
    const matching = items.filter((line) => line.kind === benefit.kind);
    if (matching.length === 0) continue; // 该权益在本单没有同类商品，不产生分摊
    const eligibleCents = sumCents(matching.map((line) => line.cents));
    const cap = capsByBenefit.get(benefitId) ?? 0;
    const sponsorCents = Math.min(cap, eligibleCents);
    if (sponsorCents <= 0) continue;
    shares.set(benefitId, sponsorCents);

    // 按行金额比例向下取整，尾差放到最后一行，保证各行之和等于总赞助额。
    let allocated = 0;
    matching.forEach((line, idx) => {
      const lineSponsorCents = idx === matching.length - 1
        ? sponsorCents - allocated
        : Math.floor((sponsorCents * line.cents) / eligibleCents);
      allocated += lineSponsorCents;
      lineSponsor.set(line.id, { benefitId, sponsorCents: lineSponsorCents });
    });
  }
  return { shares, lineSponsor };
}

export class Sale {
  constructor({
    saleId, ticketId, merchantId, channel, atMs, grossCents, items,
    shares, lineSponsor, credentialKey = null, counterId = null, device = null,
    ticketVersion,
  }) {
    this.saleId = saleId;
    this.ticketId = ticketId;
    this.merchantId = merchantId;
    this.channel = channel; // online | offline
    this.atMs = atMs;
    this.grossCents = grossCents;
    this.items = items.map((line) => ({ ...line }));
    this.credentialKey = credentialKey;
    this.counterId = counterId;
    this.device = device;
    this.status = 'authorized'; // authorized | captured | released
    this.ticketVersion = ticketVersion;
    /** benefitId -> 授权额、实际核销额、已退赞助额 */
    this.benefits = new Map();
    for (const [benefitId, cents] of shares) {
      this.benefits.set(benefitId, {
        authorizedCents: cents, capturedSponsorCents: 0, returnedSponsorCents: 0,
      });
    }
    this.lineSponsor = new Map(lineSponsor);
    this.events = [];
  }

  get authorizedCents() {
    return sumCents([...this.benefits.values()].map((b) => b.authorizedCents));
  }

  get capturedSponsorCents() {
    return sumCents([...this.benefits.values()].map((b) => b.capturedSponsorCents));
  }

  get returnedSponsorCents() {
    return sumCents([...this.benefits.values()].map((b) => b.returnedSponsorCents));
  }

  /** 球迷当前单的自付：总消费减净赞助。 */
  selfPayCents() {
    return this.grossCents - (this.capturedSponsorCents - this.returnedSponsorCents);
  }

  record(event) {
    this.events.push({ ...event, seq: this.events.length + 1 });
  }

  /** 预授权转核销；实收小于预授权时由服务层先释放差额。 */
  markCaptured(actualShares) {
    if (this.status !== 'authorized') {
      throw new DomainError(ErrorCode.ALREADY_REPORTED,
        `消费 ${this.saleId} 当前状态为 ${this.status}，不能核销`, { saleId: this.saleId });
    }
    for (const [benefitId, sponsorCents] of actualShares) {
      const entry = this.benefits.get(benefitId);
      if (!entry) throw new DomainError(ErrorCode.NOT_FOUND, '核销权益不在原授权范围内');
      entry.capturedSponsorCents = sponsorCents;
    }
    this.status = 'captured';
  }

  markReleased() {
    this.status = 'released';
  }

  /**
   * 计算退货对应的赞助减少额（按行）。
   * @param {Array<{id:string, cents:number}>} returns 行退货额；等于整行金额时退原赞助额
   * @returns {Map<string, number>} benefitId -> 减少的赞助额
   */
  computeReturnReduction(returns) {
    const reduction = new Map();
    for (const returned of returns) {
      const line = this.items.find((candidate) => candidate.id === returned.id);
      if (!line) throw new DomainError(ErrorCode.NOT_FOUND, `退货行 ${returned.id} 不属于本单`);
      const sponsored = this.lineSponsor.get(returned.id);
      if (!sponsored || sponsored.sponsorCents === 0) continue;
      const back = returned.cents >= line.cents
        ? sponsored.sponsorCents
        : proportionalFloor(sponsored.sponsorCents, returned.cents, line.cents);
      if (back <= 0) continue;
      reduction.set(
        sponsored.benefitId,
        (reduction.get(sponsored.benefitId) ?? 0) + back,
      );
    }
    return reduction;
  }

  noteReturn(reduction) {
    for (const [benefitId, cents] of reduction) {
      const entry = this.benefits.get(benefitId);
      entry.returnedSponsorCents += cents;
    }
  }

  /** 收银员视图：本单哪一份优惠仍有效、还剩多少自付；不含其他消费与票面价格。 */
  cashierView() {
    return {
      saleId: this.saleId,
      merchantId: this.merchantId,
      status: this.status,
      grossCents: this.grossCents,
      benefits: [...this.benefits.entries()].map(([benefitId, b]) => ({
        benefitId,
        authorizedCents: b.authorizedCents,
        activeSponsorCents: b.capturedSponsorCents - b.returnedSponsorCents,
        returnedSponsorCents: b.returnedSponsorCents,
      })),
      selfPayCents: this.selfPayCents(),
    };
  }
}
