# 竞价打分 v1 · 口径定稿（2026-11-10 用户拍板，定死不再扩字段）

> 本文件是竞价打分口径的**唯一权威出处**。后续采集脚本、存储结构、日志一律按本套执行；
> 如需变更（加字段/改阈值语义/合成总分），必须重新拍板并更新本文件。

## 三个独立信号（仅此三项，不合成单一分数）

| # | 信号 | 判据 | 输出 |
|---|---|---|---|
| ① | 竞价涨跌幅标记 | 竞价涨幅 **> +3%** → `strong`（强势）；**< -3%** → `weak`（走弱）；区间内（含边界 3.00）→ `neutral` | `chgLevel` |
| ② | 竞价额占比 | `9:25 竞价成交金额 ÷ 昨日全天成交额`（昨日额取 ztpool 池记录 `amount`；缺失 → `null` 如实标注，不造数） | `amtRatio` |
| ③ | 一字缩量检测 | **一字板前提**（竞价涨幅达涨停幅，走 `limit_caliber` 新口径分板块阈值：主板10/创科20/ST5/北证30，容差 0.5pp）下：占比 **< yiziRatioMax（默认 2%）** → `yizi_shrink`（缩量强封）；反之 → `yizi_heavy`（一字放量，潜在分歧/开板）；占比缺失 → `shrink:null` 不猜 | `yizi:{is,shrink}` |

## 配套约束（拍板原话固化）

1. **只采集 9:25 定格快照**——9:15~9:20 可撤单段一概丢弃，不进任何计算（采集侧窗口 09:25~09:29 强制拦截，窗口外拒绝落库）；
2. **只产标记/统计值/原始读数**，sidecar 证据档；**不注入主情绪引擎、不自动影响仓位打分**；
3. **竞价 UI 卡已接入（2026-11-30 用户拍板，样本满 7 天后）**：工作台证据层卡（`s-page-overview-evidence.js` drawAuction）+ 经典研报视图「竞价观察」卡（`app.js loadAuctionCard`，读 `data/auction_score.json`）。仍为只读 sidecar 展示，不改变约束 2；
4. **阈值全部参数化**（`config.paper.auctionScore.chgThreshold / yiziRatioMax`），留对照回测入口 `scripts/auction_sensitivity.mjs`（阈值网格重算矩阵），后续做敏感性测试。

## 边界备注

v1 **不合成综合竞价信号**——三个信号分开保留，人工对照复盘；跑一段时间、看懂各自失效场景后，再讨论是否合成。

## 实现落点（代码/调度/存储）

| 环节 | 位置 | 说明 |
|---|---|---|
| 采集 | `scripts/fetch_auction.mjs` | crontab **9:26** 工作日；窗口内 ulist 快照（竞价价/量/额）；窗口外拒绝落库（`--force` 仅形态验证） |
| 计分 | `src/auction_score.js`（纯函数）+ `scripts/auction_score.mjs` | crontab **9:27** 工作日；按日幂等 |
| 存储 | `data/auction_history.json` / `data/auction_score.json` | 独立档，fail-open；任何异常不触碰主链 |
| UI | `s-page-overview-evidence.js`（工作台）+ `app.js loadAuctionCard`（经典视图） | 2026-11-30 拍板接入；只读证据卡 |
| paper 层 | `src/slippage_model.js dynamicSlip`（r0=0.25）→ `src/paper.js impactSlip` → `scripts/paper_daily.mjs` | 动态滑点 v2 已启用（2026-11-30 拍板；容量项分母=9:25 真实竞价额，`PAPER_AUCTION_SLIP=0` 可回退 flat 基线） |
| 敏感性 | `scripts/auction_sensitivity.mjs` | 只读、不落库；样本 <5 天时输出仅供参考提示 |
| 测试 | `test/auction_score.test.mjs`（6 条） | 边界 3.00 中性、缺失不猜、创业板 20cm 走分板块阈值、不合成总分字段断言 |

## 已知局限（如实备注）

- 竞价额占比的「昨日全天额」当前取 `ztpool_history` 末条池记录（昨日涨停池内的票口径精确；池外标的占比为 `null`）；
- 一字判据依赖竞价涨幅达到涨停幅——ST/北证等特殊板按 `limit_caliber` 分板块阈值自动适配；
- 首笔数据 2026-11-11 9:26 落档，满 5 个交易日（约 11-17）后跑敏感性矩阵再定阈值终值。
