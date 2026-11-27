// 权益目录：每个权益有品类、票根限额、活动总额、使用窗口、再用与叠用约定。

import { localAt, inHalfOpenWindow } from './time.mjs';

export class Benefit {
  constructor(id, facts, eventDate) {
    this.id = id;
    this.kind = facts.kind;
    this.perTicketCents = facts.perTicketCents;
    this.capCents = facts.capCents;
    this.reusableAfterReturn = facts.reusableAfterReturn;
    this.stackableWith = new Set(facts.stackableWith ?? []);
    this.startMs = localAt(eventDate, facts.from);
    this.endMs = localAt(eventDate, facts.until);
  }

  windowOpenAt(atMs) {
    return inHalfOpenWindow(atMs, this.startMs, this.endMs);
  }

  /** 叠用必须双方互相声明；同一权益不能与自身“叠用”，同品类互斥由球迷选择。 */
  canStackWith(other) {
    if (this.id === other.id) return false;
    return this.stackableWith.has(other.id) && other.stackableWith.has(this.id);
  }
}

export class Catalog {
  constructor(benefits) {
    this.benefits = new Map(benefits.map((b) => [b.id, b]));
  }

  get(id) {
    return this.benefits.get(id);
  }

  require(id) {
    const benefit = this.get(id);
    if (!benefit) throw new Error(`目录中没有权益 ${id}`);
    return benefit;
  }

  /** 同一笔消费选择的多项权益必须两两可叠用，且品类互斥校验留给调用方做逐行匹配。 */
  assertStackable(ids) {
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = this.require(ids[i]);
        const b = this.require(ids[j]);
        if (!a.canStackWith(b)) {
          return { ok: false, pair: [a.id, b.id] };
        }
      }
    }
    return { ok: true };
  }
}

export function buildCatalog(benefitRecords, eventDate) {
  return new Catalog(
    [...benefitRecords].map(([id, facts]) => new Benefit(id, facts, eventDate)),
  );
}
