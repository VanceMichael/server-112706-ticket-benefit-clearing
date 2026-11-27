// 对账入口（只读）：
//   node src/reconcile.mjs sponsor [权益编号] [门店号]
//   node src/reconcile.mjs merchant 门店号
//   node src/reconcile.mjs fan 票根号 [HH:MM]
// 全部基于本地虚构资料重放，不联网、不写文件。

import { pathToFileURL } from 'node:url';
import { loadArchive } from './source.mjs';
import { buildService, replayReceipts, EVENT_DATE } from './ingest.mjs';
import { localAt } from './time.mjs';

async function build() {
  const groups = await loadArchive();
  const { service } = buildService(groups);
  await replayReceipts(service, groups);
  return service;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main([role, ...args]) {
  const service = await build();
  if (role === 'sponsor') {
    const [benefitId, merchantId] = args;
    if (benefitId) return print(service.sponsorView(benefitId, merchantId ? { merchantId } : {}));
    return print(service.ledger.campaignTotals());
  }
  if (role === 'merchant') {
    const [merchantId] = args;
    if (!merchantId) throw new Error('用法：reconcile merchant 门店号');
    return print({ merchantId, receivables: service.merchantReceivables(merchantId) });
  }
  if (role === 'fan') {
    const [ticketId, hhmm] = args;
    if (!ticketId) throw new Error('用法：reconcile fan 票根号 [HH:MM]');
    const atMs = hhmm ? localAt(EVENT_DATE, hhmm) : Date.now();
    return print(service.fanView(ticketId, atMs));
  }
  if (role === 'counter') {
    const [counterId] = args;
    if (!counterId) return print([...service.counters.values()].map((c) => c.snapshot()));
    return print(service.counters.get(counterId)?.snapshot() ?? { error: `找不到柜台 ${counterId}` });
  }
  throw new Error('未知视角，可选 sponsor | merchant | fan | counter');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
