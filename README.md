# 票根消费权益的离线额度与赞助清分

检票声明、活动权益、设备额度和收银回传为虚构数据。资料入口按来源与原编号读取
记录，保留发布方字段和缺值。

运行需要 Node.js 22.23.4，无第三方依赖。

```sh
npm test                       # 全部领域规则测试（node:test）
npm run source                 # 原始资料可读性与编号索引
npm run source -- '票务提供方' 'T1-C'
npm run reconcile -- sponsor D-C           # 赞助方：某权益活动/门店额度
npm run reconcile -- merchant shop-2       # 商家：每笔消费应收
npm run reconcile -- fan T1 15:00          # 球迷：可用与设备保留权益
npm run reconcile -- counter L-30          # 离线柜台额度与凭据状态
```

原始资料位于 `data/campaign-statements.json`，字段语义见
[资料约定](docs/sources.md)，领域模型与对账不变量见[领域设计](docs/domain.md)。

## 模块地图

| 文件 | 职责 |
| --- | --- |
| `src/source.mjs` | 按资料来源与原编号读取原始记录（保留缺值，不做替代） |
| `src/time.mjs` / `money.mjs` | UTC+08:00 半开窗口、整数分与比例向下取整 |
| `src/ticket.mjs` | 票根状态机：误读更正 vs 入场退款、新签发资格闸口 |
| `src/catalog.mjs` | 权益目录：品类、窗口、限额、双向叠用约定 |
| `src/benefit-account.mjs` | 票根×权益账户：可用、设备保留、再用回额、永久放弃 |
| `src/sponsor-ledger.mjs` | 赞助预算：已花/已承诺/争议/离线专项预留 |
| `src/offline.mjs` | 离线柜台额度、凭据状态机、收回与晚回报 |
| `src/sales.mjs` | 消费聚合：逐行赞助分摊、自付、退货扣减 |
| `src/delegation.mjs` | 同行者一次性匿名代用凭据 |
| `src/service.mjs` | 服务编排：串行事务、版本冲突与三种出路 |
| `src/ingest.mjs` | 从原始资料重建服务状态并按业务时刻重放回执 |
| `src/settlement.mjs` | 结算期冻结、后续差额、争议归责 |
| `src/reconcile.mjs` | 赞助方/商家/球迷/柜台只读对账入口 |
