// 测试共享夹具：从虚构资料构建服务，并提供活动日本地时刻快捷方式。
import { loadArchive } from '../src/source.mjs';
import { buildService, replayReceipts, EVENT_DATE } from '../src/ingest.mjs';
import { localAt } from '../src/time.mjs';

export const at = (hhmm) => localAt(EVENT_DATE, hhmm);

export async function freshService() {
  const groups = await loadArchive();
  return buildService(groups);
}

export async function replayedService() {
  const groups = await loadArchive();
  const built = buildService(groups);
  const receipts = await replayReceipts(built.service, groups);
  return { ...built, groups, receipts };
}

export const mealItem = (id, cents, kind = 'food') => ({ id, kind, cents });
export const giftItem = (id, cents) => ({ id, kind: 'local-gift', cents });
