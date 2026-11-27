// 结算账本：按结算日冻结已核对结果；结算日后到达的合法变动进入后续差额期，
// 已核对的结算保留原样（只追加、不回改）。

import { dayStart, utcDay } from './time.mjs';

export class SettlementBook {
  constructor() {
    /** 每期冻结时的赞助台账快照与逐单清单。 */
    this.periods = new Map();
    /** 结算日后到达的变动（退货/差额），等待下一差额期处理。 */
    this.pendingAdjustments = [];
  }

  /**
   * 冻结一个结算期。
   * @param {object} args
   * @param {string} args.cutoffDay 结算日（UTC 日历日，含当日之前收到的回执）
   * @param {import('./service.mjs').BenefitService} args.service
   * @param {Array<{id:string, facts:object}>} args.receipts 原始回执，用于按 receivedOn 归属
   */
  closePeriod({ cutoffDay, service, receipts }) {
    const cutoffMs = dayStart(cutoffDay);
    const inPeriodReceipts = receipts
      .filter(({ facts }) => dayStart(facts.receivedOn) <= cutoffMs);

    const saleIds = new Set(inPeriodReceipts.map(({ facts }) => facts.sale));
    const sales = [...saleIds].map((saleId) => service.sales.get(saleId)).filter(Boolean);

    const statement = {
      cutoffDay,
      closedAt: Date.now(),
      sales: sales.map((sale) => ({
        saleId: sale.saleId,
        merchantId: sale.merchantId,
        channel: sale.channel,
        grossCents: sale.grossCents,
        netSponsorCents: sale.capturedSponsorCents - sale.returnedSponsorCents,
        receivableCents: sale.selfPayCents(),
        disputedCents: sale.disputedCents ?? 0,
      })),
      sponsorTotals: service.ledger.campaignTotals().map((summary) => ({
        benefitId: summary.benefitId,
        ...summary.total,
      })),
    };
    this.periods.set(cutoffDay, statement);
    return statement;
  }

  /** 结算日后到达的合法变动：不回改已核对期，登记为后续差额。 */
  registerLateAdjustment(cutoffDay, adjustment) {
    this.pendingAdjustments.push({
      cutoffDay,
      recordedDay: utcDay(Date.now()),
      ...adjustment,
    });
  }

  hasPeriod(cutoffDay) {
    return this.periods.has(cutoffDay);
  }

  getPeriod(cutoffDay) {
    return this.periods.get(cutoffDay);
  }
}
