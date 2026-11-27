// 同行者代用：球迷不向商家实名，仅发放一次性匿名凭据。
// 凭据沿用票务匿名体系（票根别名 + 随机 key），收银员看到的仍是凭据而非人。

import { randomUUID } from 'node:crypto';
import { DomainError, ErrorCode } from './errors.mjs';

export class Delegation {
  constructor({ ticketId, benefitIds, expireAt, maxUses }) {
    this.code = `del-${randomUUID()}`;
    this.ticketId = ticketId;
    this.benefitIds = [...benefitIds];
    this.expireAt = expireAt;
    this.maxUses = maxUses;
    this.usedCount = 0;
    this.redeemedSales = [];
    this.status = 'active';
  }

  assertUsable(atMs) {
    if (this.status !== 'active' || this.usedCount >= this.maxUses) {
      throw new DomainError(ErrorCode.CREDENTIAL_VOID, '同行授权已用尽或已停用', { code: this.code });
    }
    if (atMs >= this.expireAt) {
      throw new DomainError(ErrorCode.WINDOW_CLOSED, '同行授权已过期', { code: this.code });
    }
  }

  markUsed(saleId) {
    this.usedCount += 1;
    this.redeemedSales.push(saleId);
    if (this.usedCount >= this.maxUses) this.status = 'consumed';
  }
}

export class DelegationRegistry {
  constructor() {
    this.byCode = new Map();
  }

  issue(ticketId, benefitIds, { expireAt, maxUses = 1 }) {
    const delegation = new Delegation({ ticketId, benefitIds, expireAt, maxUses });
    this.byCode.set(delegation.code, delegation);
    return delegation;
  }

  require(code) {
    const delegation = this.byCode.get(code);
    if (!delegation) {
      throw new DomainError(ErrorCode.CREDENTIAL_UNKNOWN, '同行授权凭据无法识别', { code });
    }
    return delegation;
  }
}
