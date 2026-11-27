// 票根聚合：票务提供方的原始记录与事后回报。
// 两种回报语义不同（见 docs/sources.md）：
//  - entry-read-error：撤回检票事实，本人视为从未入场；更正前已确证发生的折扣由活动承担，
//    但更正到达后不得再新签发权益。
//  - refund-after-entry：只调整主交易（票款退款），检票事实与赛后权益资格保留。

import { instantOrNull } from './time.mjs';
import { DomainError, ErrorCode } from './errors.mjs';

export class Ticket {
  /**
   * @param {object} base 票务提供方基础事实
   * @param {Array<object>} corrections 针对本票根的回报，按 at 升序
   */
  constructor(base, corrections) {
    this.ticketId = base.id;
    this.campaign = base.facts.campaign;
    this.alias = base.facts.alias;
    this.enteredAt = instantOrNull(base.facts.enteredAt);
    this.ticketState = base.facts.ticketState;
    this.corrections = corrections.map((record) => ({
      id: record.id,
      ...record.facts,
      // 兼容 ISO 字符串与已是毫秒的输入；切勿对毫秒再 Date.parse（会得 NaN）。
      atMs: typeof record.facts.atMs === 'number'
        ? record.facts.atMs
        : Date.parse(record.facts.at),
    }));
    /** 票根权益账户版本：任何新授权/作废/退货再用都会递增，用于并发冲突判定。 */
    this.version = 1;
  }

  /** 最早的误读更正到达时刻；没有则为 null。 */
  get entryWithdrawnAt() {
    const hit = this.corrections.find((c) => c.cause === 'entry-read-error');
    return hit ? hit.atMs : null;
  }

  /** 入场退款回报（主交易退款，不撤回检票）。 */
  get refundedAt() {
    const hit = this.corrections.find((c) => c.cause === 'refund-after-entry');
    return hit ? hit.atMs : null;
  }

  /** 当前是否仍保留实际检票事实。 */
  get hasEntered() {
    if (this.enteredAt == null) return false;
    return this.entryWithdrawnAt == null;
  }

  /**
   * 在某时刻能否新授予权益。
   * 未检票或误读更正已到达 → 拒绝；入场退款不影响赛后权益。
   */
  canIssueAt(atMs) {
    if (this.enteredAt == null) {
      return { ok: false, code: ErrorCode.NOT_ENTERED, reason: '票根没有实际检票记录' };
    }
    const withdrawnAt = this.entryWithdrawnAt;
    if (withdrawnAt != null && atMs >= withdrawnAt) {
      return { ok: false, code: ErrorCode.ISSUANCE_FROZEN, reason: '误读更正已到达，停止新签发' };
    }
    return { ok: true };
  }

  bumpVersion() {
    this.version += 1;
    return this.version;
  }
}

/**
 * 从“票务提供方”资料分组构建票根索引。
 * 基础记录与更正记录按 correctionOf 关联；同一业务对象保留多条原始资料。
 */
export function buildTicketRegistry(ticketRecords) {
  const bases = new Map();
  const correctionsByTarget = new Map();
  for (const [id, facts] of ticketRecords) {
    if (facts.correctionOf) {
      const list = correctionsByTarget.get(facts.correctionOf) ?? [];
      list.push({ id, facts });
      correctionsByTarget.set(facts.correctionOf, list);
    } else {
      bases.set(id, { id, facts });
    }
  }
  const tickets = new Map();
  for (const [id, base] of bases) {
    const corrections = (correctionsByTarget.get(id) ?? [])
      .sort((a, b) => Date.parse(a.facts.at) - Date.parse(b.facts.at));
    tickets.set(id, new Ticket(base, corrections));
  }
  return tickets;
}

export function requireTicket(registry, ticketId) {
  const ticket = registry.get(ticketId);
  if (!ticket) throw new DomainError(ErrorCode.NOT_FOUND, `找不到票根 ${ticketId}`, { ticketId });
  return ticket;
}
