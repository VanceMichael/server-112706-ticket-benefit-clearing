// 从原始资料分组（loadArchive 的结果）重建可运行的服务状态。
// 回执按 occurredAt（活动日本地时刻）重放业务顺序；receivedOn 只影响结算归属期。

import { BenefitService } from './service.mjs';
import { buildTicketRegistry } from './ticket.mjs';
import { buildCatalog } from './catalog.mjs';
import { localAt, dayStart, utcDay } from './time.mjs';
import { DomainError, ErrorCode } from './errors.mjs';
import { sumCents } from './money.mjs';

export const EVENT_DATE = '2027-03-18';
export const CAMPAIGN = 'derby-day';

export function buildService(groups) {
  const tickets = buildTicketRegistry(groups.get('票务提供方'));
  const catalog = buildCatalog(groups.get('权益与资金约定'), EVENT_DATE);
  const service = new BenefitService({ catalog, tickets, eventDate: EVENT_DATE });

  for (const [id, facts] of groups.get('设备配额')) {
    service.registerCounter({ id, facts }, facts.ticketGrants ?? []);
  }
  return { service, tickets, catalog };
}

/** 找到离线柜台里对应某消费的活动凭据（资料中部分回执不重复携带 transactionKey）。 */
function resolveGrantKey(service, counterId, facts) {
  if (facts.transactionKey) return facts.transactionKey;
  const counter = service.counters.get(counterId);
  const grant = [...counter.grants.values()].find((g) => g.saleId === facts.sale);
  if (!grant) {
    raiseUnknown(counterId, facts);
  }
  return grant.key;
}

function raiseUnknown(counterId, facts) {
  throw new DomainError(ErrorCode.CREDENTIAL_UNKNOWN,
    `回执 ${facts.sale} 找不到对应离线凭据`, { counterId, sale: facts.sale });
}

/**
 * 按业务发生顺序重放全部收银回执，返回逐张回执的处理结果。
 * 同一回执重复回报会被拒绝（已发生的核销不会被覆盖）。
 */
export async function replayReceipts(service, groups) {
  const seen = new Set();
  const ordered = [...groups.get('收银回执')]
    .map(([id, facts]) => ({ id, facts }))
    .sort((a, b) => localAt(EVENT_DATE, a.facts.occurredAt) - localAt(EVENT_DATE, b.facts.occurredAt));

  const results = [];
  for (const { id, facts } of ordered) {
    if (seen.has(id)) {
      throw new DomainError(ErrorCode.ALREADY_REPORTED, `回执 ${id} 已回报过`, { receiptId: id });
    }
    seen.add(id);
    const atMs = localAt(EVENT_DATE, facts.occurredAt);
    const counterId = facts.grant;
    const key = resolveGrantKey(service, counterId, facts);

    if (facts.kind === 'captured') {
      const view = await service.reportOfflineReceipt(counterId, { ...facts, transactionKey: key, id }, {
        items: facts.items,
        atMs,
      });
      results.push({ receiptId: id, type: 'captured', receivedOn: facts.receivedOn, view });
    } else if (facts.kind === 'partial-return') {
      const { sale, outcome } = await service.returnItems({
        saleId: facts.sale,
        returns: facts.returns,
        atMs,
        receiptId: id,
      });
      results.push({ receiptId: id, type: 'partial-return', receivedOn: facts.receivedOn, view: sale, outcome });
    } else {
      throw new DomainError(ErrorCode.NOT_FOUND, `未知回执类型 ${facts.kind}`, { receiptId: id });
    }
  }
  return results;
}

/** 计算一张已结算消费在某日是否应进入结算期（按回执收到日，而非业务发生日）。 */
export function receivedOnOrBefore(receivedOn, cutoffDay) {
  return dayStart(receivedOn) <= dayStart(cutoffDay);
}

export { sumCents, utcDay };
