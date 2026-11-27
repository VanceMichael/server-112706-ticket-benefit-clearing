# 票根消费权益的离线额度与赞助清分

检票声明、活动权益、设备额度和收银回传为虚构数据。 资料入口按来源与原编号读取记录，保留发布方字段和缺值。

运行需要 Node.js 22.23.4，无第三方依赖。使用 `npm test` 检查资料可读性和编号索引。

```sh
npm run source
npm run source -- '票务提供方'
npm run source -- '票务提供方' 'T1-C'
```

原始资料位于 `data/campaign-statements.json`。其中 `sets` 按来源分类，`id` 是该来源的资料编号，`facts` 是发送方实际提供的内容。同一业务对象可以对应多条原始资料。字段语义见[资料约定](docs/sources.md)。
