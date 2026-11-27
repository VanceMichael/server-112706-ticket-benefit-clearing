// 票根权益账户：每张票根 × 每项权益一份，记录票根限额的占用与可用。
// 收银员只能看到本单，看不到其他消费；球迷侧可分辨“可用”与“暂由设备保留”。

import { DomainError, ErrorCode } from './errors.mjs';

export class BenefitAccount {
  constructor(ticketId, benefitId, limitCents, reusableAfterReturn) {
    this.ticketId = ticketId;
    this.benefitId = benefitId;
    this.limitCents = limitCents;
    this.reusableAfterReturn = reusableAfterReturn;
    this.heldCents = 0;        // 已授权未核销（在线预授权 + 离线已签发未回报）
    this.spentCents = 0;      // 当前仍有效的已核销净额
    this.returnedCents = 0;   // 累计已退回的赞助份额
    this.recreditedCents = 0; // 依再用约定真正回到账户、可再次使用的额度
    this.forfeitedCents = 0;  // 不可再用/窗口外退货而永久不可再用的额度
  }

  /**
   * 可用 = 限额 - 设备保留 - 有效已花 - 永久放弃。
   * 可再用的退货会降低 spentCents 从而恢复可用；不可再用的退货转入 forfeitedCents，可用不恢复。
   */
  availableCents() {
    return this.limitCents - this.heldCents - this.spentCents - this.forfeitedCents;
  }

  reserve(cents) {
    if (cents > this.availableCents()) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED,
        '票根本权益剩余限额不足',
        { benefitId: this.benefitId, available: this.availableCents(), asked: cents });
    }
    this.heldCents += cents;
  }

  /** 授权转核销（实收小于预授权时，差额先释放再核销实收）。 */
  capture(authorizedCents, actualSponsorCents) {
    this.heldCents -= authorizedCents;
    this.spentCents += actualSponsorCents;
  }

  release(cents) {
    this.heldCents -= cents;
  }

  /**
   * 退货回额。净已花无条件下降（可清分金额减少）；
   * 只有约定可再用且仍在窗口时才恢复票根可用限额，否则计入永久放弃。
   * @returns {{reused:boolean}}
   */
  applyReturn(sponsorCents, { withinWindow }) {
    this.spentCents -= sponsorCents;
    this.returnedCents += sponsorCents;
    if (this.reusableAfterReturn && withinWindow) {
      this.recreditedCents += sponsorCents;
      return { reused: true };
    }
    this.forfeitedCents += sponsorCents;
    return { reused: false };
  }

  /** 离线授权作废且无消费。 */
  voidHold(cents) {
    this.heldCents -= cents;
  }

  fanView() {
    return {
      benefitId: this.benefitId,
      limitCents: this.limitCents,
      availableCents: this.availableCents(),
      heldByDeviceCents: this.heldCents,
      spentCents: this.spentCents,
      returnedCents: this.returnedCents,
      recreditedCents: this.recreditedCents,
      forfeitedCents: this.forfeitedCents,
    };
  }
}

export class BenefitAccounts {
  constructor() {
    /** @type {Map<string, BenefitAccount>} key: ticketId|benefitId */
    this.accounts = new Map();
  }

  static key(ticketId, benefitId) {
    return `${ticketId}|${benefitId}`;
  }

  ensure(ticket, benefit) {
    const key = BenefitAccounts.key(ticket.ticketId, benefit.id);
    let account = this.accounts.get(key);
    if (!account) {
      account = new BenefitAccount(
        ticket.ticketId, benefit.id, benefit.perTicketCents, benefit.reusableAfterReturn,
      );
      this.accounts.set(key, account);
    }
    return account;
  }

  get(ticketId, benefitId) {
    return this.accounts.get(BenefitAccounts.key(ticketId, benefitId));
  }

  forTicket(ticketId) {
    return [...this.accounts.values()].filter((a) => a.ticketId === ticketId);
  }
}
